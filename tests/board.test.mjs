// The board script `/progress connect` writes, run the way every other agent runs it: plain
// Node, no Claude Code. Needs Node 22.18+ or 24 (it reads hooks/board-script.ts directly).
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { createServer, request } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { registerHooks } from 'node:module'
import { basename, join, resolve, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { test as nodeTest } from 'node:test'
import fs from 'node:fs'
import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { runInNewContext } from 'node:vm'
import assert from 'node:assert/strict'
import { pickSurface, AGENT_ENV_VARS, sshTargetOf, pagePortOf } from '../hooks/surface.ts'
import { BOARD_SCRIPT } from '../hooks/board-script.ts'
import { replaceEntryCall } from './page-reader-fixture.mjs'
import { boardRun, geminiBoardCommand, normalizeCommandPath, opencodeBoardCommand } from '../hooks/board-commands.ts'
import { RELEASED } from '../hooks/released.ts'
import { makeFolderCommand, moveFileCommand } from '../hooks/old-months-run.ts'
import { liveBoardScript, pageDonePath } from '../hooks/live-page.ts'
import { EN } from '../hooks/strings-en.ts'
import { ZH_TW } from '../hooks/i18n.ts'
import { ZH_CN } from '../hooks/strings-zh-cn.ts'
import { noAddress, readPrintedLink, withoutSsh, wordingsOf } from './helpers/printed-link.mjs'
import { immutableQuestionFiles } from '../scripts/question-files.ts'
import { recentInboxFiles } from '../scripts/inbox-files.ts'
import { dropServerMemoryEnv, serverMemoryArgs, serverMemoryEnv } from '../scripts/server-runtime.ts'
import { identityOf, isPrivateRuntimeDacl, isPrivateRuntimeSddl, MESSAGE_FOLDER_ENV, privateRuntimeFolder, RUNTIME_FOLDER_ENV, runtimeFolderHandoff } from '../scripts/runtime-folder.ts'
import { AGENT_ICONS } from '../hooks/agent-icons.ts'
import { partTest } from '../scripts/ci-impact.mjs'
import { bigBoard, bigBoardNow } from './fixtures/big-board.mjs'
import { neverShown } from './fixtures/never-shown.mjs'

// The Windows board job runs this file in two parts, and each part runs its share of the tests: the
// file alone took about 5 minutes there, with a ten-minute limit for the whole set (#899).
const test = partTest(nodeTest)

const SWEEP_ARMED_KEY = createHash('sha256').update('hand-kept-sweep-armed').digest('hex')

// A pid no process can have on the systems CI runs, for a stand-in page record of a dead process
// (#1518): above Linux's pid_max (4194304) and not a multiple of 4, so Windows cannot have it
// either. The old 999999 can be a real Linux pid.
const deadPid = 9999999

test('the stand-in dead pid is a number no process has', () => {
  // If it ever ran, a stand-in record would read as a live page. Signal 0 checks without sending.
  assert.throws(() => process.kill(deadPid, 0), error => error.code === 'ESRCH')
})

const TORN_NOW = Date.parse('2026-10-20T12:00:00Z')
const tornDay = () => '# Progress\r\n\r\n## Synthetic day\r\n### Hand task alpha\r\n- [ ] Plan\r\n\r\n### Hand task beta\r\n- [ ] Review\r\n\r\n' +
  ['codex', 'cursor', 'gemini', 'grok', 'opencode', 'hermes', 'claude'].map((agent, i) =>
    `<!-- auto session=${10000000 + i} agent=${agent} state=working updated=2026-10-20T12:00:00Z -->\r\n### Day task ${i + 1}\r\n- [ ] Next step\r\n${i === 6 ? '<!-- /auto se' : `<!-- /auto session=${10000000 + i} -->\r\n`}`,
  ).join('\r\n')
const tornFiles = dir => ({ files: Object.fromEntries(readdirSync(dir).filter(name => name === 'progress.md' || name.startsWith('progress.md.torn-')).map(name => [name, readFileSync(join(dir, name))])) })
const tornChange = text => `Date.now = () => ${TORN_NOW}\n${text}`

test('L5 torn tail: the board warns in one line and still shows every complete block', async () => {
  const file = tornDay()
  const warning = 'progress.md has a cut-off marker line; 1 task may be hidden'
  for (const args of [[], ['--chat'], ['--keys', '']]) {
    const ran = chatRun(args, { file: () => file, change: tornChange })
    assert.equal(ran.status, 0, ran.stderr)
    assert.equal(ran.stdout.split(warning).length - 1, 1, ran.stdout)
    for (const title of ['Hand task alpha', 'Hand task beta', ...Array.from({ length: 7 }, (_, i) => `Day task ${i + 1}`)]) assert.ok(ran.stdout.includes(title), ran.stdout)
  }
  for (const [lang, words] of [['en', warning], ['zh-TW', 'progress.md 有一行標記未寫完，可能有 1 項工作未顯示'], ['zh-CN', 'progress.md 有一行标记未写完，可能有 1 项工作未显示']]) {
    const ran = chatRun(['--chat'], { file: () => file, lang, change: tornChange })
    assert.equal(ran.stdout.split(words).length - 1, 1, ran.stdout)
  }
  const watched = chatRun(['--watch'], { file: () => file, change: tornChange, preload: `const write = process.stdout.write.bind(process.stdout)
process.stdout.write = (chunk, ...rest) => { const result = write(chunk, ...rest); if (String(chunk).includes('task may be hidden')) process.exit(0); return result }` })
  assert.equal(watched.status, 0, watched.stderr)
  assert.equal(watched.stdout.split(warning).length - 1, 1)
  const document = jsonRun({ file, now: TORN_NOW })
  assert.deepEqual(document.notices, [warning])
  for (let i = 1; i <= 7; i++) assert.ok([...document.working, ...document.waiting, ...document.stopped].some(row => row.title === `Day task ${i}`))
  const board = await page(file, {}, [], TORN_NOW)
  try {
    const model = (await board.call('GET', '/api/board')).json().model
    assert.equal(model.warning, warning)
    for (let i = 1; i <= 7; i++) assert.ok([...model.groups.flatMap(group => group.rows), ...model.stopped].some(row => row.title === `Day task ${i}`))
    const html = (await board.call('GET', `/?t=${board.token}`)).body
    const dom = await pageDom(html, model)
    assert.equal(dom.node('board').textContent.split(warning).length - 1, 1)
  } finally { await board.close() }
})

test('an ordinary comment that starts with the word auto hides its lines as before and shows no warning', () => {
  const file = '## P\n### Keep me\n<!-- auto archive of old work\n## Old\n### Old task\n-->\n'
  for (const args of [[], ['--chat'], ['--keys', '']]) {
    const board = chatRun(args, { file: () => file, change: tornChange })
    assert.equal(board.status, 0, board.stderr)
    assert.ok(board.stdout.includes('Keep me'), board.stdout)
    assert.ok(!board.stdout.includes('Old task') && !board.stdout.includes('may be hidden'), board.stdout)
  }
  for (const [args, input] of [
    [['--codex-event'], { session_id: 'synthetic-ordinary-239', hook_event_name: 'SessionStart' }],
    [['--agent-status', '--agent', 'gemini'], { session_id: 'synthetic-ordinary-239', state: 'working' }],
    [['--codex-report', '--session', 'synthetic-ordinary-239'], { project: 'P', title: 'New report', state: 'working', steps: ['- [ ] Next'] }],
  ]) {
    const ran = chatRun(args, { file: () => file, input: JSON.stringify(input), inspect: tornFiles })
    assert.equal(ran.status, 0, ran.stderr)
    assert.deepEqual(ran.files['progress.md'].subarray(0, Buffer.byteLength(file)), Buffer.from(file))
    assert.deepEqual(Object.keys(ran.files), ['progress.md'])
    const board = chatRun([], { file: () => ran.files['progress.md'], change: tornChange })
    assert.equal(board.status, 0, board.stderr)
    assert.ok(board.stdout.includes('Keep me'), board.stdout)
    assert.ok(!board.stdout.includes('Old task') && !board.stdout.includes('may be hidden'), board.stdout)
  }
})

test('a cut marker in the middle of the file is named without saying the end is cut', () => {
  const file = '## P\n### Earlier task\n<!-- auto se\n## Later\n### Later task\n- [ ] Next\n'
  for (const [lang, warning] of [
    ['en', 'progress.md has a cut-off marker line; 1 task may be hidden'],
    ['zh-TW', 'progress.md 有一行標記未寫完，可能有 1 項工作未顯示'],
    ['zh-CN', 'progress.md 有一行标记未写完，可能有 1 项工作未显示'],
  ]) {
    const board = chatRun(['--chat'], { file: () => file, lang, change: tornChange })
    assert.equal(board.status, 0, board.stderr)
    assert.equal(board.stdout.split(warning).length - 1, 1, board.stdout)
    assert.ok(board.stdout.includes('Earlier task') && board.stdout.includes('Later task'), board.stdout)
    assert.doesNotMatch(board.stdout, /The end|結尾|结尾/)
  }
})

test('L5 torn tail: a reporter append repairs the tail or reports why, never fails silently', () => {
  for (const [args, payload] of [
    [['--codex-event'], { session_id: 'synthetic-codex-239', hook_event_name: 'SessionStart' }],
    [['--agent-status', '--agent', 'gemini'], { session_id: 'synthetic-gemini-239', state: 'working' }],
  ]) {
    const file = tornDay()
    const ran = chatRun(args, { file: () => file, input: JSON.stringify(payload), inspect: tornFiles })
    assert.equal(ran.status, 0, ran.stderr)
    const repaired = ran.files['progress.md'].toString('utf8')
    assert.ok(repaired.startsWith(file.slice(0, -'<!-- /auto se'.length)))
    assert.ok(repaired.includes('<!-- /auto session=10000006 -->'))
    assert.ok(repaired.includes('source='))
    const failed = chatRun(args, { file: () => file, input: JSON.stringify(payload), inspect: tornFiles, preload: questionFault(`const open = fs.openSync
fs.openSync = (file, ...rest) => { if (String(file).includes('.torn-')) throw Object.assign(new Error('denied'), { code: 'EACCES' }); return open(file, ...rest) }`) })
    assert.equal(failed.status, 1)
    assert.equal(failed.stderr.trim().split('\n').length, 1, failed.stderr)
    assert.match(failed.stderr, /report could not be saved.*EACCES/i)
    assert.equal(failed.files['progress.md'].toString('utf8'), file)
  }
})

test('a cut end marker with later blocks after it still lets reporters write and keeps the file\'s bytes', () => {
  const file = tornDay() + '\r\n\r\n## Later project\r\n<!-- auto session=abcdef12 agent=cursor state=working -->\r\n### Later complete task\r\n- [ ] Preserve\r\n<!-- /auto session=abcdef12 -->\r\n### Later hand task\r\n- [ ] Preserve too\r\n'
  for (const [args, payload] of [
    [['--codex-event'], { session_id: 'synthetic-later-239', hook_event_name: 'SessionStart' }],
    [['--agent-status', '--agent', 'gemini'], { session_id: 'synthetic-later-239', state: 'working' }],
    [['--codex-report', '--session', 'synthetic-later-239'], { project: 'Later report', title: 'New report', state: 'working', steps: ['- [ ] Next'] }],
  ]) {
    const ran = chatRun(args, { file: () => file, input: JSON.stringify(payload), inspect: tornFiles })
    assert.equal(ran.status, 0, ran.stderr)
    assert.equal(ran.stderr, '')
    assert.deepEqual(ran.files['progress.md'].subarray(0, Buffer.byteLength(file)), Buffer.from(file))
    assert.ok(ran.files['progress.md'].length > Buffer.byteLength(file))
    assert.deepEqual(Object.keys(ran.files), ['progress.md'])
    const board = chatRun([], { file: () => ran.files['progress.md'], change: tornChange })
    assert.equal(board.status, 0, board.stderr)
    assert.ok(board.stdout.includes('Later complete task') && board.stdout.includes('Later hand task'), board.stdout)
    assert.match(board.stdout, /cut-off marker line/)
  }
})

test('an old-style comment that starts like an auto marker still lets reporters write', () => {
  for (const comment of ['<!-- auto archive of old work\n## Old\n-->\n', '<!-- auto session=abcdef12 agent=aider\n### Open task\n- [ ] Keep\n<!-- /auto session=abcdef12 -->\n']) {
    const file = `## P\n### Earlier task\n- [ ] Next\n${comment}`
    for (const [args, payload] of [
      [['--codex-event'], { session_id: 'synthetic-comment-239', hook_event_name: 'SessionStart' }],
      [['--agent-status', '--agent', 'gemini'], { session_id: 'synthetic-comment-239', state: 'working' }],
    ]) {
      const ran = chatRun(args, { file: () => file, input: JSON.stringify(payload), inspect: tornFiles })
      assert.equal(ran.status, 0, ran.stderr)
      assert.deepEqual(ran.files['progress.md'].subarray(0, Buffer.byteLength(file)), Buffer.from(file))
      assert.ok(ran.files['progress.md'].toString('utf8').includes('source='))
      assert.deepEqual(Object.keys(ran.files), ['progress.md'])
      const board = chatRun([], { file: () => ran.files['progress.md'], change: tornChange })
      assert.equal(board.status, 0, board.stderr)
      assert.ok(board.stdout.includes('Earlier task'), board.stdout)
      if (comment.includes('Open task')) assert.ok(board.stdout.includes('Open task'), board.stdout)
    }
  }
})

test('a failed fragment save leaves no extra file next to the board', () => {
  for (const fault of [
    `const open = fs.openSync
const fragments = new Set()
fs.openSync = (file, ...args) => { const fd = open(file, ...args); if (String(file).includes('.torn-')) fragments.add(fd); return fd }
const write = fs.writeFileSync
fs.writeFileSync = (file, data, ...args) => { if (fragments.has(file)) { write(file, data.subarray(0, 1)); throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }) }; return write(file, data, ...args) }`,
    `fs.fsyncSync = () => { throw Object.assign(new Error('sync failed'), { code: 'EIO' }) }`,
    `const read = fs.readFileSync
fs.readFileSync = (file, ...args) => { if (String(file).includes('.torn-')) throw Object.assign(new Error('read failed'), { code: 'EIO' }); return read(file, ...args) }`,
    `const read = fs.readFileSync
fs.readFileSync = (file, ...args) => String(file).includes('.torn-') ? Buffer.from('wrong bytes') : read(file, ...args)`,
    `const rename = fs.renameSync
fs.renameSync = (from, to) => { if (String(to).endsWith('progress.md')) throw Object.assign(new Error('rename failed'), { code: 'EACCES' }); return rename(from, to) }`,
  ]) {
    const file = tornDay()
    const ran = chatRun(['--codex-event'], { file: () => file, input: JSON.stringify({ session_id: 'synthetic-cleanup-239', hook_event_name: 'SessionStart' }), inspect: tornFiles, preload: questionFault(fault) })
    assert.equal(ran.status, 1, ran.stderr)
    assert.equal(ran.stderr.trim().split('\n').length, 1, ran.stderr)
    assert.deepEqual(ran.files['progress.md'], Buffer.from(file))
    assert.deepEqual(Object.keys(ran.files), ['progress.md'])
    assert.ok(!ran.wrote.some(name => name.startsWith('progress.md.')), ran.wrote.join('\n'))
  }
})

test('a refused fragment save says nothing changed in every language', () => {
  for (const [lang, message] of [['en', 'nothing changed'], ['zh-TW', '沒有改任何東西'], ['zh-CN', '没有改动任何内容']]) {
    const file = tornDay()
    const ran = chatRun(['--codex-event'], { lang, file: () => file, input: JSON.stringify({ session_id: 'synthetic-refusal-239', hook_event_name: 'SessionStart' }), inspect: tornFiles, preload: questionFault(`const read = fs.readFileSync
fs.readFileSync = (file, ...args) => String(file).includes('.torn-') ? Buffer.from('wrong bytes') : read(file, ...args)`) })
    assert.equal(ran.status, 1)
    assert.ok(ran.stderr.includes(message), ran.stderr)
    assert.deepEqual(ran.files['progress.md'], Buffer.from(file))
    assert.deepEqual(Object.keys(ran.files), ['progress.md'])
  }
})

test('an empty baked progress path uses the usual progress file', () => {
  const ran = chatRun([], { change: text => `globalThis.AGENT_BOARD.path = ''\n${text}` })
  assert.equal(ran.status, 0, ran.stderr)
  assert.ok(ran.stdout.includes('Rate-limit the public endpoints'), ran.stdout)
})

test('a torn tail keeps every byte of the torn fragment in a file beside progress.md', () => {
  for (const fragment of [Buffer.from('<!-- /auto se'), Buffer.from('<!-- auto session=partial agent=codex -->\r\n### 還沒寫完\r\n- [ ] Keep this\r\n'), Buffer.concat([Buffer.from('<!-- auto session=partial agent=codex -->\n### Cut UTF-8 '), Buffer.from([0xe4, 0xb8])])]) {
    const prefix = tornDay().slice(0, -'<!-- /auto se'.length) + '<!-- /auto session=10000006 -->\r\n\r\n'
    const file = Buffer.concat([Buffer.from(prefix), fragment])
    const ran = chatRun(['--codex-event'], { file: () => file, input: JSON.stringify({ session_id: 'synthetic-bytes-239', hook_event_name: 'SessionStart' }), inspect: tornFiles })
    assert.equal(ran.status, 0, ran.stderr)
    const saved = Object.entries(ran.files).filter(([name]) => name.startsWith('progress.md.torn-'))
    const isCompleteStart = fragment.toString('latin1').split('\n')[0].includes('-->')
    assert.equal(saved.length, isCompleteStart ? 0 : 1)
    if (isCompleteStart) assert.deepEqual(ran.files['progress.md'].subarray(0, file.length), file)
    else assert.deepEqual(saved[0][1], fragment)
    assert.deepEqual(ran.files['progress.md'].subarray(0, Buffer.byteLength(prefix)), Buffer.from(prefix))
  }
})

test('a block without an end marker at the end of the file stays on the board and is not set aside', () => {
  for (const ending of ['', '\n']) {
    const file = `## P\n### Hand\n- [ ] Plan\n<!-- auto session=abcdef12 agent=aider state=working -->\n### Aider task\n- [ ] Keep${ending}`
    const ran = chatRun(['--codex-event'], { file: () => file, input: JSON.stringify({ session_id: 'synthetic-valid-239', hook_event_name: 'SessionStart' }), inspect: tornFiles })
    assert.equal(ran.status, 0, ran.stderr)
    assert.ok(ran.files['progress.md'].toString('utf8').startsWith(file))
    assert.deepEqual(Object.keys(ran.files), ['progress.md'])
    const board = chatRun([], { file: () => ran.files['progress.md'], change: tornChange })
    assert.ok(board.stdout.includes('Aider task') && board.stdout.includes('Hand'), board.stdout)
    assert.ok(!board.stdout.includes('may be hidden'), board.stdout)
  }
})

// A block cut off in the middle of the file: no end marker, and more sections after it.
const cutBoard = (cut = '55fb44cb') => ['# Progress', '', '## demo-152', '', `<!-- auto session=${cut} agent=codex state=waiting updated=2026-10-20T01:17:08.128Z source=turns -->`, '### Add a shelf', '> waiting on your repl', '', '## demo-154', '',
  '<!-- auto session=1d0ef21d agent=codex state=waiting updated=2026-10-20T04:12:58.831Z -->', '### Fix the working text', '- [?] Ship it, OK?', '<!-- /auto session=1d0ef21d -->', '',
  '<!-- auto session=9a9a9a9a agent=codex state=done updated=2026-10-10T04:12:58.831Z -->', '### A finished plan', '- [x] Did it', '<!-- /auto session=9a9a9a9a -->', '', '### Hand-kept task', '- [ ] Keep me', ''].join('\n')
const cutFollowing = cutBoard().slice(cutBoard().indexOf('\n\n## demo-154'))
const cutFiles = dir => ({ board: readFileSync(join(dir, 'progress.md'), 'utf8'), archive: readdirSync(dir).filter(name => name.startsWith('progress-archive-')).map(name => readFileSync(join(dir, name), 'utf8')).join('\n') })

const cutDate = new Date(Date.parse('2026-10-20T01:17:08.128Z'))
const cutDay = `${String(cutDate.getMonth() + 1).padStart(2, '0')}-${String(cutDate.getDate()).padStart(2, '0')}`
// Off a terminal the script draws 80 columns, so the notice wraps onto two rows at a space.
const oneLine = text => text.replace(/\n/g, ' ')

test('the board script places a cut-off block notice at the bottom by agent and date in every language, and leaves it out of --chat', () => {
  for (const [lang, words] of [
    ['en', `A Codex task from ${cutDay} was cut off when its session crashed. It's shown as it was; its last lines may show twice.`],
    ['zh-TW', `${cutDay}的一個 Codex 工作在 session 當掉時被截斷了，照原樣顯示；最後幾行可能會出現兩次。`],
    ['zh-CN', `${cutDay}的一个 Codex 工作在 session 崩溃时被截断了，按原样显示；最后几行可能会出现两次。`],
  ]) {
    const board = chatRun([], { file: () => cutBoard(), lang, change: tornChange })
    assert.equal(board.status, 0, board.stderr)
    assert.equal(oneLine(board.stdout).split(words).length - 1, 1, board.stdout)
    assert.equal(oneLine(board.stdout).trimEnd().endsWith(words), true, board.stdout)
    assert.ok(board.stdout.includes('Fix the working text') && board.stdout.includes('Hand-kept task'), board.stdout)
    const chat = chatRun(['--chat'], { file: () => cutBoard(), lang, change: tornChange })
    assert.equal(chat.status, 0, chat.stderr)
    assert.equal(oneLine(chat.stdout).includes(words), false, chat.stdout)
  }
})

test('the board script names a block cut off at the end of the file once the file has been still for 10 seconds', { timeout: 30_000 }, async () => {
  const endCut = `${cutBoard().slice(0, cutBoard().indexOf('\n\n## demo-154'))}\n`
  const words = `A Codex task from ${cutDay} was cut off when its session crashed. It's shown as it was; its last lines may show twice.`
  const touch = ageMs => questionFault(`const at = (${TORN_NOW} - ${ageMs}) / 1000\nfs.utimesSync(path.join(__dirname, 'progress.md'), at, at)`)
  const settled = chatRun([], { file: () => endCut, change: tornChange, preload: touch(11_000) })
  assert.equal(settled.status, 0, settled.stderr)
  assert.equal(oneLine(settled.stdout).split(words).length - 1, 1, settled.stdout)
  const fresh = chatRun([], { file: () => endCut, change: tornChange, preload: touch(9_000) })
  assert.equal(fresh.status, 0, fresh.stderr)
  assert.equal(oneLine(fresh.stdout).includes(words), false, fresh.stdout)
  const source = `import { readFileSync as fixtureReadClock } from 'node:fs'
Date.now = () => { try { return Number(fixtureReadClock(globalThis.AGENT_BOARD.path + '.clock', 'utf8')) } catch { return ${TORN_NOW} } }
${BOARD_SCRIPT}`
  const served = await page(endCut, {}, [], TORN_NOW, source)
  try {
    const at = (TORN_NOW - 9000) / 1000
    utimesSync(served.path, at, at)
    const ledgerFile = join(served.dir, 'progress-questions.json')
    const poll = async () => assert.equal((await served.call('GET', '/api/board')).status, 200)
    await poll()
    assert.equal(existsSync(ledgerFile), false, 'an unsettled incomplete source must not write a ledger')
    writeFileSync(served.path + '.clock', String(TORN_NOW + 3000))
    await poll()
    assert.equal(existsSync(ledgerFile), true, 'unchanged text must cross the settling boundary before it writes')
    writeFileSync(served.path + '.clock', String(TORN_NOW))
    renameSync(ledgerFile, ledgerFile + '.synthetic-saved')
    await poll()
    assert.equal(existsSync(ledgerFile), false, 'a changed clock must invalidate the settled snapshot and refuse a write')
  } finally {
    await served.close()
  }
})

test('--tidy beside a block cut off in the middle of the file archives the finished block after it alone and keeps the rest', () => {
  const ran = chatRun(['--tidy'], { file: () => cutBoard(), change: tornChange, inspect: cutFiles })
  assert.equal(ran.status, 0, ran.stderr)
  assert.ok(ran.archive.includes('A finished plan') && !ran.archive.includes('Add a shelf') && !ran.archive.includes('Ship it') && !ran.archive.includes('Keep me'), ran.archive)
  assert.equal(ran.board, cutBoard().replace('<!-- auto session=9a9a9a9a agent=codex state=done updated=2026-10-10T04:12:58.831Z -->\n### A finished plan\n- [x] Did it\n<!-- /auto session=9a9a9a9a -->\n\n', ''))
})

// Seven days of history in an open hand-kept task (#922 items 2 and 6), through the board script's
// sweep (--tidy) and its terminal board. Made-up data; the clock is the script's Date.now.
const HIST_NOW = Date.parse('2026-10-16T12:00:00.000Z')
const histDay = (() => {
  const date = new Date(HIST_NOW)
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
})()
const histRun = (args, file, beside = {}) => chatRun(args, {
  file: () => file,
  beside,
  change: text => `Date.now = () => ${HIST_NOW}\n${text}`,
  inspect: dir => ({
    board: readFileSync(join(dir, 'progress.md'), 'utf8'),
    archive: readdirSync(dir).filter(name => name.includes('-archive-')).map(name => readFileSync(join(dir, name), 'utf8')).join(''),
  }),
})
const HIST_TASK = '## synthetic-project\n### Synthetic long task\n- [x] Old one <!-- done 2026-10-01 -->\n- [-] Old cancelled <!-- done 2026-10-05 -->\n- [x] Recent one <!-- done 2026-10-14 -->\n- [ ] Still open\n'

test('an open hand-kept task moves steps done more than 7 days ago to the archive and keeps one summary line', () => {
  const ran = histRun(['--tidy'], HIST_TASK)
  assert.equal(ran.status, 0, ran.stderr)
  assert.equal(ran.board, '## synthetic-project\n### Synthetic long task\n2 earlier steps archived (from 10-01 to 10-05)\n- [x] Recent one <!-- done 2026-10-14 -->\n- [ ] Still open\n')
  assert.ok(ran.archive.includes(`## synthetic-project · ${histDay}\n### Synthetic long task\n- [x] Old one <!-- done 2026-10-01 -->\n- [-] Old cancelled <!-- done 2026-10-05 -->`), ran.archive)
  assert.ok(!ran.archive.includes('Recent one'), ran.archive)
})

test('open, waiting and blocked steps and owner lines never move, however old', () => {
  const kept = '## synthetic-project\n### Synthetic old task\n> Owner words <!-- done 2020-01-01 -->\n- [ ] Todo <!-- done 2020-01-01 -->\n- [~] Doing <!-- done 2020-01-01 -->\n- [?] Waiting, OK? <!-- done 2020-01-01 -->\n- [>] Running <!-- done 2020-01-01 -->\n- [!] Blocked — why <!-- done 2020-01-01 -->\n- [x] Fresh <!-- done 2026-10-16 -->\n'
  // A second task shows the sweep did run: its old finished step moves while the first is untouched.
  const ran = histRun(['--tidy'], `${kept}### Synthetic other task\n- [x] Long gone <!-- done 2020-01-01 -->\n- [ ] Open\n`)
  assert.equal(ran.status, 0, ran.stderr)
  assert.equal(ran.board, `${kept}### Synthetic other task\n1 earlier step archived (from 01-01 to 01-01)\n- [ ] Open\n`)
  assert.ok(ran.archive.includes('- [x] Long gone'), ran.archive)
  for (const word of ['Todo', 'Doing', 'Waiting', 'Running', 'Blocked', 'Owner words']) assert.ok(!ran.archive.includes(word), word)
})

test('a done step with no date is stamped with today and is not archived on the first pass', () => {
  const ran = histRun(['--tidy'], '## synthetic-project\n### Synthetic task\n- [x] Undated done\n- [-] Undated cancelled\n- [ ] Still open\n')
  assert.equal(ran.status, 0, ran.stderr)
  assert.equal(ran.board, `## synthetic-project\n### Synthetic task\n- [x] Undated done <!-- done ${histDay} -->\n- [-] Undated cancelled <!-- done ${histDay} -->\n- [ ] Still open\n`)
  assert.equal(ran.archive, '')
})

test('a second pass adds to the summary line instead of writing another', () => {
  // The first pass wrote its line in zh-TW; this pass speaks English and still finds it.
  const board = '## synthetic-project\n### Synthetic long task\n已封存 2 個較早的步驟（10-01 至 10-05）\n- [x] Older still <!-- done 2026-09-28 -->\n- [ ] Still open\n'
  const ran = histRun(['--tidy'], board)
  assert.equal(ran.status, 0, ran.stderr)
  assert.equal(ran.board, '## synthetic-project\n### Synthetic long task\n3 earlier steps archived (from 09-28 to 10-05)\n- [ ] Still open\n')
})

test('a step ticked on the board is stamped that day, and a press on a stamped line still finds it', () => {
  const board = '## Job search\n### Fabrikam fellowship\n- [x] Draft the statement <!-- done 2026-10-10 -->\n- [ ] Ask two referees\n'
  const ran = histRun(['--keys', 'x'], board)
  assert.equal(ran.status, 0, ran.stderr)
  assert.ok(ran.stdout.includes('Done: “Ask two referees”.'), ran.stdout)
  assert.equal(ran.board, `## Job search\n### Fabrikam fellowship\n- [x] Draft the statement <!-- done 2026-10-10 -->\n- [x] Ask two referees <!-- done ${histDay} -->\n`)
})

test('historyDays in progress-settings.json changes the 7 days, and a missing file means 7', () => {
  const board = '## synthetic-project\n### Synthetic task\n- [x] Four days old <!-- done 2026-10-12 -->\n- [ ] Still open\n'
  assert.equal(histRun(['--tidy'], board).board, board)
  assert.equal(histRun(['--tidy'], board, { 'progress-settings.json': 'not json' }).board, board)
  const ran = histRun(['--tidy'], board, { 'progress-settings.json': '{"historyDays": 3}\n' })
  assert.equal(ran.status, 0, ran.stderr)
  assert.equal(ran.board, '## synthetic-project\n### Synthetic task\n1 earlier step archived (from 10-12 to 10-12)\n- [ ] Still open\n')
})

test('a reporter for another session writes below a block cut off in the middle of the file, and one for its own session writes its block in place of the marker line', () => {
  for (const [args, payload] of [
    [['--codex-event'], { session_id: 'synthetic-cut-239', hook_event_name: 'SessionStart' }],
    [['--agent-status', '--agent', 'gemini'], { session_id: 'synthetic-cut-239', state: 'working' }],
    [['--codex-report', '--session', 'synthetic-cut-239'], { project: 'demo-152', title: 'New report', state: 'working', steps: ['- [ ] Next'] }],
  ]) {
    // The marker this reporter gives the session, from a first report on an empty board.
    const first = chatRun(args, { file: () => '# Progress\n', input: JSON.stringify(payload), inspect: cutFiles })
    const marker = /<!-- auto session=([0-9a-f]{8})[^\n]*-->/.exec(first.board)
    assert.ok(marker, `${args[0]}: ${first.board}`)
    const [ownMarker, id] = marker
    const other = chatRun(args, { file: () => cutBoard(), input: JSON.stringify(payload), inspect: cutFiles })
    assert.equal(other.status, 0, other.stderr)
    assert.ok(other.board.startsWith(cutBoard()) && other.board.length > cutBoard().length, `${args[0]}: ${other.board}`)
    // Its own block has no end marker: the reporter writes its closed block in place of the
    // marker line, and the old lines and every section after them stay byte for byte.
    const ownFile = cutBoard().replace(/<!-- auto session=55fb44cb[^\n]*-->/, ownMarker)
    const own = chatRun(args, { file: () => ownFile, input: JSON.stringify(payload), inspect: cutFiles })
    assert.equal(own.status, 0, `${args[0]}: ${own.stderr}`)
    assert.ok(own.board.startsWith(`# Progress\n\n## demo-152\n\n<!-- auto session=${id}`), `${args[0]}: ${own.board}`)
    assert.ok(own.board.endsWith(`<!-- /auto session=${id} -->\n### Add a shelf\n> waiting on your repl${cutFollowing}`), `${args[0]}: ${own.board}`)
  }
})

test('the board script records no question from the half-written last line of a block cut off in the middle', () => {
  const ran = chatRun(['--keys', ''], { file: () => cutBoard().replace('> waiting on your repl', '- [?] Paint it, O'), inspect: dir => ({ ...questionFiles(dir), ...cutFiles(dir) }) })
  assert.equal(ran.status, 0, ran.stderr)
  assert.deepEqual(JSON.parse(ran.files['progress-questions.json']).records.map(row => row.words), ['Ship it, OK?'])
})

test('the board script shows a frozen question once in full without its cut-off prefix', () => {
  const cut = cutBoard().replace('> waiting on your repl', '- [?] Paint it, O')
  const whole = cut.replace('- [?] Paint it, O', '- [?] Paint it, OK?\n<!-- /auto session=55fb44cb -->')
  const seeded = chatRun(['--keys', ''], { file: () => whole, change: tornChange, inspect: questionFiles })
  assert.equal(seeded.status, 0, seeded.stderr)
  for (const args of [[], ['--keys', ''], ['--chat']]) {
    const shown = chatRun(args, { file: () => cut, beside: seeded.files, change: tornChange })
    assert.equal(shown.status, 0, shown.stderr)
    assert.equal(shown.stdout.split('Paint it, OK?').length - 1, 1, shown.stdout)
    assert.doesNotMatch(shown.stdout, /Paint it, O(?!K\?)/)
  }
})

test('the board script refuses a hide when the question block loses its end marker during the press', () => {
  const whole = cutBoard().replace('2026-10-20T01:17:08.128Z', new Date(TORN_NOW).toISOString()).replace('> waiting on your repl', '- [?] Paint it, OK?\n<!-- /auto session=55fb44cb -->')
  const seeded = chatRun(['--keys', ''], { file: () => whole, change: tornChange, inspect: questionFiles })
  assert.equal(seeded.status, 0, seeded.stderr)
  const paint = JSON.parse(seeded.files['progress-questions.json']).records.find(record => record.words === 'Paint it, OK?')
  const ran = chatRun(['--keys', 'h'], {
    file: () => whole, beside: seeded.files, change: tornChange, inspect: dir => ({ ...questionFiles(dir), ...cutFiles(dir) }),
    preload: questionFault(`Error.stackTraceLimit = 50
const original = fs.readFileSync
const progress = path.join(__dirname, 'progress.md')
const answered = path.join(__dirname, 'progress-answered.json')
let isCut = false
fs.readFileSync = (file, ...rest) => {
  const frames = new Error().stack?.split('\\n') ?? []
  if (!isCut && String(file) === answered && frames.some(line => /^\\s+at act \\(/.test(line)) && frames.some(line => /^\\s+at rewrite \\(/.test(line)) && !frames.some(line => /^\\s+at view \\(/.test(line))) {
    isCut = true
    fs.writeFileSync(progress, original(progress, 'utf8').replace('<!-- /auto session=55fb44cb -->', ''))
  }
  return original(file, ...rest)
}`),
  })
  assert.equal(ran.status, 0, ran.stderr)
  assert.equal(ran.board, whole.replace('<!-- /auto session=55fb44cb -->', ''))
  assert.ok(ran.stdout.includes(EN.hideFailed), ran.stdout)
  assert.equal(JSON.parse(ran.answered ?? '{"answered":[]}').answered.includes(paint.id), false)
  const records = JSON.parse(ran.files['progress-questions.json']).records
  assert.deepEqual(records.filter(record => record.words === paint.words).map(record => record.id), [paint.id])
  assert.equal(records.find(record => record.id === paint.id).isUnresolved, true)
})

test('the board script unhides a frozen question without consuming an unmapped legacy acknowledgement', () => {
  const whole = cutBoard().replace('2026-10-20T01:17:08.128Z', new Date(TORN_NOW).toISOString()).replace('> waiting on your repl', '- [?] Paint it, OK?\n<!-- /auto session=55fb44cb -->')
  const seeded = chatRun(['--keys', ''], { file: () => whole, change: tornChange, inspect: questionFiles })
  assert.equal(seeded.status, 0, seeded.stderr)
  const paint = JSON.parse(seeded.files['progress-questions.json']).records.find(record => record.words === 'Paint it, OK?')
  const legacy = '55fb44cb 0 Paint it, OK?'
  const ran = chatRun(['--keys', 'u'], {
    file: () => whole.replace('<!-- /auto session=55fb44cb -->', ''),
    beside: { ...seeded.files, 'progress-answered.json': JSON.stringify({ answered: [paint.id, legacy] }) },
    change: tornChange, inspect: questionFiles,
  })
  assert.equal(ran.status, 0, ran.stderr)
  assert.ok(ran.stdout.includes(EN.boardShown), ran.stdout)
  assert.deepEqual(JSON.parse(ran.answered).answered, [legacy])
  const records = JSON.parse(ran.files['progress-questions.json']).records
  assert.deepEqual(records.filter(record => record.words === paint.words).map(record => record.id), [paint.id])
  assert.equal(records.find(record => record.id === paint.id).isUnresolved, true)
})

test('an invalid report leaves the cut marker untouched and creates no saved fragment', () => {
  for (const [args, payload] of [[['--codex-event'], { session_id: 'bad' }], [['--codex-report', '--session', 'synthetic-invalid-239'], { title: '', steps: [] }]]) {
    const file = tornDay()
    const ran = chatRun(args, { file: () => file, input: JSON.stringify(payload), inspect: tornFiles })
    assert.equal(ran.status, 1, ran.stderr)
    assert.deepEqual(ran.files['progress.md'], Buffer.from(file))
    assert.deepEqual(Object.keys(ran.files), ['progress.md'])
  }
})

test('restoring a cut end marker preserves non-ASCII session bytes and report text', () => {
  const file = '## P\n<!-- auto session=工作 agent=aider -->\n### Keep\n- [ ] Next\n<!-- /auto session='
  const ran = chatRun(['--codex-report', '--session', 'synthetic-unicode-239'], { file: () => file, input: JSON.stringify({ project: '專案', title: '進度', state: 'working', steps: ['- [ ] 繼續'] }), inspect: tornFiles })
  assert.equal(ran.status, 0, ran.stderr)
  const saved = ran.files['progress.md'].toString('utf8')
  assert.ok(saved.startsWith(file.slice(0, file.lastIndexOf('<!--')) + '<!-- /auto session=工作 -->\n'), saved)
  assert.ok(saved.includes('## 專案') && saved.includes('### 進度') && saved.includes('- [ ] 繼續'), saved)
})

test('a reporter repairs the cut-off end and adds its report by replacing the board once', () => {
  const ran = chatRun(['--codex-event'], { file: tornDay, input: JSON.stringify({ session_id: 'synthetic-atomic-239', hook_event_name: 'SessionStart' }), inspect: tornFiles, preload: questionFault(`const open = fs.openSync
fs.openSync = (file, flags, ...rest) => { if (String(file).endsWith('progress.md') && flags !== 'r') throw new Error('IN_PLACE_WRITE'); return open(file, flags, ...rest) }
const rename = fs.renameSync
let replacements = 0
fs.renameSync = (from, to) => { if (String(to).endsWith('progress.md') && ++replacements !== 1) throw new Error('SECOND_BOARD_WRITE'); return rename(from, to) }`) })
  assert.equal(ran.status, 0, ran.stderr)
  assert.ok(ran.files['progress.md'].toString('utf8').includes('source=codex-local'))
  assert.equal(Object.keys(ran.files).filter(name => name.startsWith('progress.md.torn-')).length, 1)
})

test('the bundled release table excludes its current board fingerprint and retains historical ownership', () => {
  const version = JSON.parse(readFileSync(new URL('../.claude-plugin/plugin.json', import.meta.url))).version
  const current = RELEASED.find(release => release.version === version)
  assert.ok(current)
  const ownFingerprint = createHash('sha256').update(BOARD_SCRIPT).digest('hex')
  assert.ok(!BOARD_SCRIPT.includes(ownFingerprint), 'a board cannot embed its own fingerprint')
  for (const fingerprint of current.board.filter(one => one !== ownFingerprint)) {
    assert.ok(BOARD_SCRIPT.includes(fingerprint), 'an earlier tag of the same manifest version remains recognized')
  }
  for (const release of RELEASED.filter(release => release.version !== version)) {
    for (const fingerprint of release.board) assert.ok(BOARD_SCRIPT.includes(fingerprint), 'historical released boards remain recognized')
  }
  for (const kind of ['skill', 'gemini', 'opencode', 'reporterSh', 'reporterPs1']) {
    for (const fingerprint of current[kind]) assert.ok(BOARD_SCRIPT.includes(fingerprint), 'current non-board ownership remains recognized')
  }
})

test('release command normalization keeps platform paths and encoded paths portable', () => {
  for (const sensitive of [false, true]) {
    const normalized = []
    for (const base of ['/home/a', '/home/b', 'C:\\Users\\a', 'C:\\Users\\b']) {
      const sep = base.startsWith('C:') ? '\\' : '/'
      const path = [base, ...(sensitive ? ["$board 'quoted' `ticks` %literal%"] : []), 'agent-board.mjs'].join(sep)
      const command = geminiBoardCommand('Board', 'Show the board.', boardRun(path))
      const canonical = normalizeCommandPath(command, path, '\0board\0')
      assert.ok(canonical.includes('\0board\0'))
      assert.notEqual(normalizeCommandPath(command + '# edited', path, '\0board\0'), canonical)
      normalized.push(canonical)
    }
    assert.ok(normalized.every(text => text === normalized[0]))
  }
})

test('generated board commands pass literal shell-sensitive paths through Gemini and OpenCode wrappers', () => {
  const root = mkdtempSync(join(tmpdir(), 'board-command-'))
  try {
    for (const folder of ['ordinary space', '中文 🧭', "cash $AB_PATH 'quote' \u0060echo probe\u0060 ; & %AB_PATH% ! ( ) { } 中文"]) {
      const directory = join(root, folder)
      mkdirSync(directory)
      const script = join(directory, 'agent-board.mjs')
      writeFileSync(script, "import { readFileSync } from 'node:fs'; process.stdout.write(JSON.stringify({ url: import.meta.url, args: process.argv.slice(2), stdin: readFileSync(0, 'utf8') }))")
      const run = boardRun(script)
      const gemini = geminiBoardCommand('Board: literal paths', 'Show the board.', run)
      const value = /^prompt = (.*)$/m.exec(gemini)?.[1]
      const prompt = JSON.parse(value)
      const geminiRun = /!\{(.*)\}/.exec(prompt)?.[1]
      const opencodeRun = /^!\u0060(.*)\u0060$/m.exec(opencodeBoardCommand('Board: literal paths', 'Show the board.', run))?.[1]
      const isWindows = process.platform === 'win32'
      for (const command of [run, geminiRun, opencodeRun]) {
        assert.ok(command)
        const result = spawnSync(isWindows ? process.env.ComSpec || 'cmd.exe' : '/bin/sh', isWindows ? ['/d', '/s', '/c', command] : ['-c', command], {
          env: { ...process.env, AB_PATH: 'expanded-wrong-path' }, input: 'AB-COMMAND-FIXTURE', encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: isWindows, timeout: 10000,
        })
        assert.equal(result.status, 0, result.stderr)
        assert.deepEqual(JSON.parse(result.stdout), { url: pathToFileURL(script).href, args: [], stdin: 'AB-COMMAND-FIXTURE' })
      }
    }
  } finally { rmSync(root, { recursive: true, force: true }) }
})

// The board script reads these times against the real clock: a waiting block shows as stopped
// after 12 hours, and an ended one is archived after three days. A fixed date would stop
// meaning the same thing the day after it was written, so each is an age from now.
const ago = ms => new Date(Date.now() - ms).toISOString().replace(/\.\d{3}Z$/, 'Z')
const WAITING_AT = ago(45 * 60 * 1000)
const WRITTEN_AT = ago(44 * 60 * 1000)
const ENDED_AT = ago(23 * 60 * 60 * 1000)

const FILE = `# Progress

## api-gateway
<!-- auto session=a1b2c3d4 agent=codex state=waiting updated=${WAITING_AT} -->
### Rate-limit the public endpoints
- [x] Added the token bucket middleware
- [?] Per-key limit — 100 or 300 a minute?
<!-- /auto session=a1b2c3d4 -->
`

const run = (lang, args = [], beside = {}, source = FILE, code = BOARD_SCRIPT) => {
  const dir = mkdtempSync(join(tmpdir(), 'board-'))
  try {
    const path = join(dir, 'progress.md')
    writeFileSync(path, source)
    for (const [name, text] of Object.entries(beside)) writeFileSync(join(dir, name), text)
    mkdirSync(join(dir, 'progress-inbox'))
    writeFileSync(join(dir, 'progress-inbox', 'gemini-turn-1-1.json'), JSON.stringify({ session_id: 'g1', cwd: join(dir, 'docs-site'), prompt_response: 'Fixed 12 broken links.' }))
    const script = join(dir, 'agent-board.mjs')
    writeFileSync(script, `globalThis.AGENT_BOARD = ${JSON.stringify({ path, lang })}\n${code}`)
    const runtime = join(dir, 'run')
    mkdirSync(runtime, { mode: 0o700 })
    const env = { ...process.env, CLAUDE_PROGRESS_FILE: '', NO_COLOR: '1', HOME: dir, USERPROFILE: dir, TEMP: dir, TMP: dir, TMPDIR: dir, XDG_RUNTIME_DIR: runtime }
    const hasMode = args.some(arg => ['--chat', '--serve', '--watch', '--html', '--keys', '--json', '--codex-event', '--codex-report', '--serve-child', '--help', '-h', 'stop'].includes(arg))
    return execFileSync(process.execPath, [script, ...(hasMode ? args : ['--print', ...args])], { env, encoding: 'utf8' })
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}

test('the board script prints the board from the file it was written for, in its language', () => {
  const text = run('en')
  assert.ok(text.startsWith('Progress  ● 1 waiting'), text)
  assert.ok(text.includes('api-gateway · Codex › Rate-limit the public endpoints'), text)
  assert.ok(text.includes('docs-site · Gemini CLI: Fixed 12 broken links.'), text)
  assert.ok(run('zh-TW').startsWith('進度  ● 1 等你'))
  assert.ok(run('en', ['--lang', 'zh-CN']).startsWith('进度'))
})

test('a --serve with an invalid --port says why and what to try without mentioning a page (#1295)', () => {
  const strings = { en: EN, 'zh-TW': ZH_TW, 'zh-CN': ZH_CN }
  for (const [lang, locale] of Object.entries(strings)) {
    for (const bad of ['65536', '0', 'abc', undefined]) {
      const cliArgs = bad === undefined ? ['--serve', '--no-open', '--port'] : ['--serve', '--no-open', '--port', bad]
      let text = ''
      try {
        run(lang, cliArgs)
        assert.fail('a --serve that started no page exits non-zero (#1292)')
      } catch (error) {
        if (error.code === 'ERR_ASSERTION') throw error
        assert.equal(error.status, 1, 'a --serve that started no page exits 1 (#1292)')
        text = error.stdout
      }
      assert.equal(text.trim().split('\n').at(-1), locale.serveFailed(locale.serveInvalidPort(bad ?? '')))
      assert.ok(!text.includes('--serve'), 'startup failure gives no instructions for an existing page')
      assert.ok(!text.includes('http://127.0.0.1:'), 'no page address was created')
    }
  }
})

test("the board script does not count a stopped session's question", () => {
  for (const lang of ['en', 'zh-TW', 'zh-CN']) for (const source of [FILE.replace(WAITING_AT, ENDED_AT), FILE.replace('state=waiting', 'state=ended'), FILE.replace('state=waiting', 'state=done')]) {
    const text = run(lang, ['--all'], {}, source)
    assert.ok(text.startsWith(({ en: 'Progress  ● 0 waiting', 'zh-TW': '進度  ● 0 等你', 'zh-CN': '进度  ● 0 等你' })[lang]), text)
    if (!source.includes('state=done')) {
      assert.ok(text.includes(({ en: '1 stopped', 'zh-TW': '1 項已停止', 'zh-CN': '1 项已停止' })[lang]), text)
    }
    assert.ok(text.includes('Per-key limit'), text)
    const chat = run(lang, ['--chat'], {}, source)
    assert.ok(chat.includes('100 or 300 a minute?'), chat)
  }
})

test("a done session's open question shows on the terminal board", () => {
  const source = FILE.replace('state=waiting', 'state=done')
  for (const lang of ['en', 'zh-TW', 'zh-CN']) for (const args of [[], ['--all'], ['--chat'], ['--keys', '']]) {
    const text = run(lang, args, {}, source)
    assert.ok(text.includes('Per-key limit'), text)
    assert.ok(text.includes('100 or 300 a minute?'), text)
    assert.ok(!text.includes('a1b2c3d4'), text)
    assert.ok(!text.includes('::'), text)
  }
})

test('the board script leaves out a question a pane on this machine marked answered', () => {
  const answered = JSON.stringify({ answered: ['a1b2c3d4 2 Per-key limit — 100 or 300 a minute?'] })
  const text = run('en', [], { 'progress-answered.json': answered })
  assert.ok(text.startsWith('Progress  ● 0 waiting'), text)
  assert.ok(text.includes('Nothing needs you right now\n1 answered, hidden'), text)
  // Its task stays with the work in progress, no longer saying it waits on you.
  assert.ok(text.includes('Rate-limit the public endpoints') && !text.includes('waiting on you'), text)
  // A broken file hides nothing.
  assert.ok(run('en', [], { 'progress-answered.json': '{' }).includes('Per-key limit'))
})

const jsonRun = ({ file = '', inbox = {}, age = 0, lang = 'en', home = dir => dir, beside = {}, now } = {}) => {
  const dir = mkdtempSync(join(tmpdir(), 'board-json-'))
  try {
    const path = join(dir, 'progress.md')
    writeFileSync(path, file)
    for (const [name, text] of Object.entries(beside)) writeFileSync(join(dir, name), text)
    mkdirSync(join(dir, 'progress-inbox'))
    for (const [name, body] of Object.entries(typeof inbox === 'function' ? inbox(dir) : inbox)) {
      const target = join(dir, 'progress-inbox', name)
      writeFileSync(target, body)
      const at = new Date(Date.now() - (typeof age === 'function' ? age(name) : age))
      utimesSync(target, at, at)
    }
    const script = join(dir, 'agent-board.mjs')
    writeFileSync(script, `globalThis.AGENT_BOARD = ${JSON.stringify({ path, lang })}\n${now === undefined ? '' : `Date.now = () => ${now}\n`}${BOARD_SCRIPT}`)
    const output = execFileSync(process.execPath, [script, '--json'], {
      env: { ...process.env, CLAUDE_PROGRESS_FILE: path, HOME: home(dir), USERPROFILE: home(dir) },
      encoding: 'utf8',
    })
    return JSON.parse(output)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const HTML_TURN = 'codex-turn-1792152000-1.json'
const HTML_QUESTION = 'Use 100 or 300 a minute?'
const htmlTurn = answer => JSON.stringify({ session_id: 'demo-1', cwd: '/work/api-gateway', last_assistant_message: answer })

test('the JSON board shows pending questions with an empty progress file', () => {
  for (const lang of ['en', 'zh-TW', 'zh-CN']) {
    const document = jsonRun({ inbox: { [HTML_TURN]: htmlTurn(HTML_QUESTION) }, lang })
    assert.equal(document.lang, lang)
    assert.equal(document.counts.needs, 1)
    assert.deepEqual(document.needs.map(item => [item.text, item.project, item.agent]), [[HTML_QUESTION, 'api-gateway', 'codex']])
  }
})

test('the JSON board keeps a stale inbox question visible until it is processed', () => {
  const document = jsonRun({ inbox: { [HTML_TURN]: htmlTurn(HTML_QUESTION) }, age: 7 * 24 * 60 * 60 * 1000 })
  assert.equal(document.needs[0].text, HTML_QUESTION)
})

test('the JSON board shows only the newest thirty inbox files', () => {
  const inbox = Object.fromEntries(Array.from({ length: 35 }, (_, i) => [
    `codex-turn-1792152000-${i}.json`,
    JSON.stringify({ session_id: `demo-${i}`, cwd: '/work/api-gateway', last_assistant_message: `Use limit ${i}?` }),
  ]))
  const document = jsonRun({ inbox, age: name => Number(name.match(/-(\d+)\.json$/)[1]) * 1000 })
  const questions = document.needs.map(item => item.text)
  for (let i = 0; i < 35; i++) assert.equal(questions.includes(`Use limit ${i}?`), i < 30, JSON.stringify(document))
})

test('the JSON board skips malformed inbox files without losing a valid question', () => {
  const document = jsonRun({ inbox: { 'codex-turn-1792152000-2.json': '{ broken', [HTML_TURN]: htmlTurn(HTML_QUESTION) } })
  assert.deepEqual(document.needs.map(item => item.text), [HTML_QUESTION])
  assert.deepEqual(jsonRun({ inbox: { [HTML_TURN]: '{ broken' } }).needs, [])
})

test('the JSON board preserves pending turn text and project names as data', () => {
  const document = jsonRun({ inbox: {
    [HTML_TURN]: JSON.stringify({ session_id: 'demo-1', cwd: '/work/<img "demo" &>', last_assistant_message: '<script>alert("demo")</script> & done?' }),
    'gemini-turn-1792152000-2.json': JSON.stringify({ session_id: 'demo-2', cwd: '/work/api-gateway', prompt_response: 'Use <demo> & "yes"?' }),
  } })
  assert.deepEqual(document.needs.map(item => [item.text, item.project]).sort(([a], [b]) => a.localeCompare(b)), [
    ['<script>alert("demo")</script> & done?', '<img "demo" &>'],
    ['Use <demo> & "yes"?', 'api-gateway'],
  ].sort(([a], [b]) => a.localeCompare(b)))
})

test('the JSON board keeps a recent acknowledgement when an expired receipt names the same inbox file', () => {
  const now = Date.parse('2026-11-04T12:00:00Z')
  const receipt = (prefix, at) => {
    const body = JSON.stringify({ version: 1, name: HTML_TURN, stamp: `${prefix}:${at}` })
    const hash = createHash('sha256').update(body).digest('hex')
    return { file: pageDonePath('progress.md', hash), body }
  }
  const ordered = (prefix, at) => Array.from({ length: 32 }, (_, i) => receipt(`${prefix}${i}`, at)).sort((a, b) => a.file.localeCompare(b.file))
  const recent = ordered('recent', now)[0]
  const expired = ordered('expired', now - 4 * 24 * 60 * 60 * 1000).at(-1)
  // The old receipt sorts last, which would overwrite the recent stamp in a single map.
  assert.ok(expired.file > recent.file)
  const document = jsonRun({ inbox: { [HTML_TURN]: htmlTurn(HTML_QUESTION) }, beside: { [recent.file]: recent.body, [expired.file]: expired.body }, now })
  assert.equal(document.counts.needs, 0)
  assert.deepEqual(document.needs, [])
})

// The CLI cannot read the plugin store's inboxDone; only a claimed file is excluded here.
test('the JSON board skips claimed inbox files while keeping the question in progress.md', () => {
  const document = jsonRun({
    file: FILE.replace('Per-key limit — 100 or 300 a minute?', HTML_QUESTION),
    inbox: { [`${HTML_TURN}.deadbeef-abc-1.taking`]: htmlTurn(HTML_QUESTION) },
  })
  assert.deepEqual(document.needs.map(item => item.text), [HTML_QUESTION])
})

// One question asked in a block and in the inbox is one card (#463), like the terminal board and --serve.
test('the JSON board shows a question that is in both an agent block and the inbox once, like the terminal board and page', () => {
  const document = jsonRun({
    file: FILE.replace('Per-key limit — 100 or 300 a minute?', HTML_QUESTION).replace('agent=codex ', 'agent=codex dir=%2Fwork%2Fapi-gateway '),
    inbox: { [HTML_TURN]: htmlTurn(HTML_QUESTION) },
  })
  assert.equal(document.counts.needs, 1)
  assert.deepEqual(document.needs.map(item => item.text), [HTML_QUESTION])
})

test('the JSON board redacts home paths and credentials before clipping pending questions', () => {
  const secret = `sk-${'a'.repeat(40)}`
  const document = jsonRun({
    home: dir => join(dir, 'demo-home'),
    inbox: dir => ({ [HTML_TURN]: htmlTurn(`Use ${join(dir, 'demo-home', 'private')} with ${secret} or wait?`) }),
  })
  const output = JSON.stringify(document)
  assert.ok(output.includes('~') && output.includes('•••') && output.includes('or wait?'), output)
  assert.ok(!output.includes('demo-home') && !output.includes(secret), output)
})

const inboxPageModel = async inbox => {
  const board = await page('', {}, [], undefined, BOARD_SCRIPT, (dir, path) => {
    writeFileSync(path, '')
    const folder = join(dir, 'progress-inbox')
    mkdirSync(folder)
    for (const [name, body] of Object.entries(inbox)) writeFileSync(join(folder, name), body)
  })
  try { return (await board.call('GET', '/api/board')).json().model } finally { await board.close() }
}

test('the board page shows only the agent and project for a pending turn without a question', async () => {
  const model = await inboxPageModel({
    [HTML_TURN]: JSON.stringify({ session_id: 'demo-1', cwd: '/work/api-gateway', prompt: 'Private prompt contents', last_assistant_message: '' }),
    'gemini-turn-1792152000-2.json': JSON.stringify({ session_id: 'demo-2', cwd: '/work/api-gateway', prompt_response: 'Private reply contents.' }),
  })
  assert.deepEqual(model.turns.map(turn => [turn.project, turn.agent]).sort((a, b) => a[1].localeCompare(b[1])), [['api-gateway', 'codex'], ['api-gateway', 'gemini']])
  const output = JSON.stringify(model.turns)
  assert.ok(!output.includes('Private prompt contents') && !output.includes('Private reply contents'), output)
})

test('the board page does not count pending turns that are not questions in Needs you', async () => {
  const model = await inboxPageModel({
    [HTML_TURN]: JSON.stringify({ session_id: 'demo-1', cwd: '/work/api-gateway', prompt: 'Private prompt contents', last_assistant_message: '' }),
  })
  assert.equal(model.counts.waiting, 0)
  assert.deepEqual(model.asks, [])
  assert.equal(model.turns.length, 1)
})

// `--chat` in a folder of its own, with the home folder, the temp folders and every XDG folder
// inside it, so no run can read or write the real ones. `home` is a path inside it. `change`
// edits the script's text first, to make it fail the way a bug in it would.
const chatRun = (args, { file = () => FILE, beside = {}, lang = 'en', isFolder = false, change = text => text, inbox = {}, inboxTimes = {}, preload = '', inspect = () => ({}), isRelativePath = false, homeName = 'Jane Doe', input = '' } = {}) => {
  const root = mkdtempSync(join(tmpdir(), 'board-chat-'))
  try {
    const home = join(root, homeName)
    const dirs = Object.fromEntries(['.claude', 'AppData', 'Local', 'Roaming', 'config', 'data', 'state', 'cache', 'run'].map(name => [name, join(home, name)]))
    for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true })
    const path = join(dirs['.claude'], 'progress.md')
    if (!isFolder) writeFileSync(path, file(home))
    else mkdirSync(path)
    for (const [name, text] of Object.entries(beside)) writeFileSync(join(dirs['.claude'], name), text)
    mkdirSync(join(dirs['.claude'], 'progress-inbox'))
    for (const [name, body] of Object.entries(inbox)) {
      const target = join(dirs['.claude'], 'progress-inbox', name)
      writeFileSync(target, body)
      if (inboxTimes[name] !== undefined) utimesSync(target, inboxTimes[name] / 1000, inboxTimes[name] / 1000)
    }
    const script = join(dirs['.claude'], 'agent-board.mjs')
    writeFileSync(script, `globalThis.AGENT_BOARD = ${JSON.stringify({ path: isRelativePath ? join('.claude', 'progress.md') : path, lang })}\n${change(BOARD_SCRIPT)}`)
    const env = {
      ...process.env,
      HOME: home, USERPROFILE: home, LOCALAPPDATA: dirs.Local, APPDATA: dirs.Roaming,
      XDG_CONFIG_HOME: dirs.config, XDG_DATA_HOME: dirs.data, XDG_STATE_HOME: dirs.state, XDG_CACHE_HOME: dirs.cache, XDG_RUNTIME_DIR: dirs.run,
      TMPDIR: dirs.run, TEMP: dirs.run, TMP: dirs.run,
      CLAUDE_PROGRESS_FILE: '', CLAUDE_CONFIG_DIR: '', NO_COLOR: '1',
    }
    const before = readdirSync(dirs['.claude']).sort()
    const unchanged = new Map(before.filter(name => statSync(join(dirs['.claude'], name)).isFile()).map(name => [name, { bytes: readFileSync(join(dirs['.claude'], name)), mtime: statSync(join(dirs['.claude'], name)).mtimeMs }]))
    for (const name of Object.keys(inbox)) {
      const relative = join('progress-inbox', name), source = join(dirs['.claude'], relative)
      unchanged.set(relative, { bytes: readFileSync(source), mtime: statSync(source).mtimeMs })
    }
    const prelude = join(dirs['.claude'], 'fault.cjs')
    if (preload) writeFileSync(prelude, preload)
    const hasMode = args.some(arg => ['--chat', '--serve', '--watch', '--html', '--keys', '--json', '--codex-event', '--codex-report', '--serve-child', '--help', '-h', 'stop'].includes(arg))
    const ran = spawnSync(process.execPath, [...(preload ? ['--require', prelude] : []), script, ...(hasMode ? args : ['--print', ...args])], { env, cwd: isRelativePath ? home : undefined, encoding: 'utf8', timeout: 20000, input })
    const modified = [...unchanged].filter(([name, old]) => !existsSync(join(dirs['.claude'], name)) || !readFileSync(join(dirs['.claude'], name)).equals(old.bytes) || statSync(join(dirs['.claude'], name)).mtimeMs !== old.mtime).map(([name]) => name)
    return { ...ran, home, path, modified, answered: existsSync(join(dirs['.claude'], 'progress-answered.json')) ? readFileSync(join(dirs['.claude'], 'progress-answered.json'), 'utf8') : null, wrote: readdirSync(dirs['.claude']).filter(name => !before.includes(name)), served: readdirSync(dirs.run), ...inspect(dirs['.claude']) }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

const questionFiles = dir => ({ files: Object.fromEntries(readdirSync(dir).filter(name => name.startsWith('progress-questions')).map(name => [name, readFileSync(join(dir, name), 'utf8')])) })
const questionFault = code => `const fs = require('node:fs')
const cp = require('node:child_process')
const path = require('node:path')
const ledger = path.join(__dirname, 'progress-questions.json')
${code}
require('node:module').syncBuiltinESMExports()
`

test('the terminal board quarantines torn ledgers and rebuilds captured identities so hiding works again', () => {
  const seed = chatRun(['--keys', ''], { inspect: questionFiles })
  assert.equal(seed.status, 0, seed.stderr)
  const original = JSON.parse(seed.files['progress-questions.json'])
  assert.equal(original.records.length, 1)
  assert.ok(Object.keys(seed.files).some(name => name.startsWith('progress-questions-source-')))
  for (const torn of ['{"version":1,"records":[', '{"version":1}\0']) {
    const ran = chatRun(['--keys', 'down h'], {
      beside: { ...seed.files, 'progress-questions.json': torn }, inspect: questionFiles,
    })
    assert.equal(ran.status, 0, ran.stderr)
    assert.ok(ran.answered, ran.stdout)
    assert.deepEqual(JSON.parse(ran.answered).answered, [original.records[0].id])
    assert.ok(JSON.parse(ran.files['progress-questions.json']).records.some(row => row.id === original.records[0].id))
    const saved = Object.keys(ran.files).filter(name => /\.torn-\d+-\d+$/.test(name))
    assert.equal(saved.length, 1)
    assert.equal(ran.files[saved[0]], torn)
  }
})

// A virus scanner or indexer can hold the ledger for a moment on Windows (#696): the
// rename is refused, then lands after a short wait, instead of failing the press. The
// refusal here is a stubbed rename, not a held file: it stands in for the transient
// EPERM the scanner gives, so the retry itself runs on every system, while the test
// below it holds the file open for real on Windows. The tick rewrites the ledger (the
// answered question's record changes); a hide writes only the hidden list, and the
// default file's choice question has no tickable step, so neither would meet the rename.
const HAND_FILE = '# Progress\n\n## demo\n### Hand task\n- [?] Ship it, OK?\n'
test('a ledger rename refused for a moment waits and lands instead of failing the press', () => {
  const seed = chatRun(['--keys', ''], { file: () => HAND_FILE, inspect: questionFiles })
  assert.equal(seed.status, 0, seed.stderr)
  const original = JSON.parse(seed.files['progress-questions.json'])
  assert.equal(original.records.length, 1)
  const inspect = dir => ({ ...questionFiles(dir), progress: readFileSync(join(dir, 'progress.md'), 'utf8') })
  const ran = chatRun(['--keys', 'x'], {
    file: () => HAND_FILE, beside: seed.files, inspect,
    // Four refusals: the three tight retries of the old code all meet one, and the
    // rename after the waits is the one that lands.
    preload: questionFault(`let refused = 0
const originalRename = fs.renameSync
fs.renameSync = (from, to, ...rest) => {
  if (String(to) === ledger && refused < 4) {
    refused += 1
    throw Object.assign(new Error('synthetic held ledger'), { code: 'EPERM' })
  }
  return originalRename(from, to, ...rest)
}`),
  })
  assert.equal(ran.status, 0, ran.stderr)
  assert.ok(ran.progress.includes('- [x] Ship it, OK?'), ran.progress)
  assert.notEqual(ran.files['progress-questions.json'], seed.files['progress-questions.json'], 'the tick rewrote the ledger')
})

test('a refused rename retry rechecks the destination and preserves another writer\'s progress or question update', () => {
  const seed = chatRun(['--keys', ''], { file: () => HAND_FILE, inspect: questionFiles })
  assert.equal(seed.status, 0, seed.stderr)
  const peerFile = '# Progress\n\n## demo\n### Concurrent task\n- [?] Keep peer question, OK?\n'
  const peerAnswered = chatRun(['--keys', 'x'], { file: () => peerFile, inspect: questionFiles })
  assert.equal(peerAnswered.status, 0, peerAnswered.stderr)
  const peerRecord = JSON.parse(peerAnswered.files['progress-questions.json']).records[0]
  assert.equal(peerRecord.isWaiting, false)
  const concurrentLedger = JSON.stringify({
    ...JSON.parse(seed.files['progress-questions.json']),
    records: [...JSON.parse(seed.files['progress-questions.json']).records, peerRecord],
  })
  const inspect = dir => ({
    ...questionFiles(dir),
    progress: readFileSync(join(dir, 'progress.md'), 'utf8'),
    temps: readdirSync(dir).filter(name => name.endsWith('.board-tmp')),
  })

  // 1. A refused progress rename preserves another writer's task and the requested tick.
  const progressRan = chatRun(['--keys', 'x'], {
    file: () => HAND_FILE, beside: seed.files, inspect,
    preload: questionFault(`const progress = path.join(__dirname, 'progress.md')
const originalRename = fs.renameSync
let refused = false
fs.renameSync = (from, to, ...rest) => {
  if (!refused && String(to) === progress) {
    refused = true
    fs.writeFileSync(progress, fs.readFileSync(progress, 'utf8') + '\\n### Concurrent task\\n- [~] Added while progress rename was refused\\n')
    throw Object.assign(new Error('synthetic held progress'), { code: 'EPERM' })
  }
  return originalRename(from, to, ...rest)
}`),
  })
  assert.equal(progressRan.status, 0, progressRan.stderr)
  assert.ok(progressRan.progress.includes('- [x] Ship it, OK?'), progressRan.progress)
  assert.ok(progressRan.progress.includes('### Concurrent task\n- [~] Added while progress rename was refused'), progressRan.progress)
  assert.deepEqual(progressRan.temps, [])

  // 2. A refused question-ledger rename preserves a concurrent question update and the requested answer,
  // without running the missing-ledger fallback or leaving stale temp files.
  const ledgerRan = chatRun(['--keys', 'x'], {
    file: () => HAND_FILE, beside: seed.files, inspect,
    preload: questionFault(`const progress = path.join(__dirname, 'progress.md')
const originalRename = fs.renameSync
const originalLink = fs.linkSync
const originalSpawn = cp.spawnSync
const probe = { links: 0, moves: 0, sources: [] }
let refused = false
fs.linkSync = (from, to) => {
  if (String(to) === ledger && String(from).endsWith('.board-tmp')) probe.links += 1
  return originalLink(from, to)
}
cp.spawnSync = (tool, argv, options) => {
  if (Array.isArray(argv) && argv.some(arg => String(arg).includes('.board-tmp'))) probe.moves += 1
  return originalSpawn(tool, argv, options)
}
fs.renameSync = (from, to, ...rest) => {
  if (String(to) === ledger && fs.readFileSync(progress, 'utf8').includes('- [x] Ship it, OK?')) {
    probe.sources.push(path.basename(String(from)))
    if (!refused) {
      refused = true
      fs.writeFileSync(ledger, ${JSON.stringify(concurrentLedger)})
      throw Object.assign(new Error('synthetic held ledger'), { code: 'EPERM' })
    }
  }
  return originalRename(from, to, ...rest)
}
process.on('exit', () => fs.writeFileSync(ledger + '.probe', JSON.stringify(probe)))`),
  })
  assert.equal(ledgerRan.status, 0, ledgerRan.stderr)
  const finalLedger = JSON.parse(ledgerRan.files['progress-questions.json'])
  const tickedRecord = finalLedger.records.find(one => one.words.includes('Ship it'))
  const concurrentRecord = finalLedger.records.find(one => one.words.includes('Keep peer question'))
  assert.ok(tickedRecord, ledgerRan.files['progress-questions.json'])
  assert.equal(tickedRecord.isWaiting, false)
  assert.ok(concurrentRecord, ledgerRan.files['progress-questions.json'])
  const probe = JSON.parse(ledgerRan.files['progress-questions.json.probe'])
  assert.equal(probe.links, 0)
  assert.equal(probe.moves, 0)
  assert.equal(probe.sources.length, 2)
  assert.notEqual(probe.sources[0], probe.sources[1], 'the stale temp was discarded and a fresh temp was written from current contents')
  assert.deepEqual(ledgerRan.temps, [])

  // 3. A changed destination after a refused rename does not count a replacement or run onReplaced:
  // if the restarted rewrite then fails persistently, the journal line is still rolled back.
  const rollbackRan = chatRun(['--keys', 'x'], {
    file: () => HAND_FILE, beside: seed.files, inspect,
    preload: questionFault(`const progress = path.join(__dirname, 'progress.md')
const originalRename = fs.renameSync
let refused = false
fs.renameSync = (from, to, ...rest) => {
  if (String(to) === progress) {
    if (!refused) {
      refused = true
      fs.writeFileSync(progress, fs.readFileSync(progress, 'utf8') + '\\n### Concurrent task\\n- [~] Still preserved\\n')
      throw Object.assign(new Error('synthetic held progress'), { code: 'EPERM' })
    }
    throw Object.assign(new Error('persistent progress refusal'), { code: 'EACCES' })
  }
  return originalRename(from, to, ...rest)
}`),
  })
  assert.equal(rollbackRan.status, 1)
  assert.match(rollbackRan.stdout + rollbackRan.stderr, /nothing was changed/)
  assert.ok(rollbackRan.progress.includes('- [?] Ship it, OK?'), rollbackRan.progress)
  assert.ok(rollbackRan.progress.includes('### Concurrent task\n- [~] Still preserved'), rollbackRan.progress)
  assert.deepEqual(rollbackRan.temps, [])
})

test('the terminal board preserves unknown JSON ledgers and never overwrites a quarantine collision', () => {
  const unknown = '{"version":99,"future":"keep these bytes"}\n'
  const kept = chatRun(['--keys', 'down h'], { beside: { 'progress-questions.json': unknown }, inspect: questionFiles })
  assert.equal(kept.status, 0, kept.stderr)
  assert.deepEqual(kept.files, { 'progress-questions.json': unknown })
  assert.equal(kept.answered, null)
  const torn = '{"version":'
  const collision = chatRun(['--keys', 'down h'], {
    beside: { 'progress-questions.json': torn }, inspect: questionFiles,
    preload: questionFault(`Date.now = () => ${Date.now()}
fs.writeFileSync(ledger + '.torn-' + Date.now() + '-' + process.pid, 'earlier quarantine')`),
  })
  assert.equal(collision.status, 0, collision.stderr)
  assert.equal(collision.files['progress-questions.json'], torn)
  assert.deepEqual(Object.values(collision.files).sort(), ['earlier quarantine', torn].sort())
  assert.equal(collision.answered, null)
})

test('ledger recovery accepts relative progress paths and treats shell-sensitive folders literally', () => {
  const settings = { isRelativePath: true, homeName: "Jane's $Board `literal`", inspect: questionFiles }
  const seed = chatRun(['--keys', ''], settings)
  assert.equal(seed.status, 0, seed.stderr)
  const ran = chatRun(['--keys', 'down h'], { ...settings, beside: { ...seed.files, 'progress-questions.json': '{' } })
  assert.equal(ran.status, 0, ran.stderr)
  assert.deepEqual(JSON.parse(ran.answered).answered, [JSON.parse(seed.files['progress-questions.json']).records[0].id])
  assert.ok(Object.values(ran.files).includes('{'))
})

test('a good ledger raced into quarantine is restored without replacing a newer ledger', () => {
  for (const hasNewer of [false, true]) {
    const good = '{"version":99,"writer":"before move"}\n'
    const newer = '{"version":99,"writer":"after move"}\n'
    const ran = chatRun(['--keys', 'down h'], {
      beside: { 'progress-questions.json': '{' }, inspect: questionFiles,
      preload: questionFault(`const native = cp.spawnSync
let raced = false
cp.spawnSync = (tool, argv, options) => {
  const quarantine = argv.some(arg => String(arg).includes('.torn-'))
  if (!raced && quarantine) {
    raced = true
    fs.writeFileSync(ledger, ${JSON.stringify(good)})
    const result = native(tool, argv, options)
    if (${hasNewer}) fs.writeFileSync(ledger, ${JSON.stringify(newer)})
    return result
  }
  return native(tool, argv, options)
}`),
    })
    assert.equal(ran.status, 0, ran.stderr)
    assert.equal(ran.files['progress-questions.json'], hasNewer ? newer : good)
    assert.equal(ran.answered, null)
    const asides = Object.keys(ran.files).filter(name => name.includes('.torn-'))
    assert.equal(asides.length, hasNewer ? 1 : 0)
    if (hasNewer) assert.equal(ran.files[asides[0]], good)
  }
})

test('a first ledger write places the file with a hard link and starts no move program', () => {
  const ran = chatRun(['--keys', ''], {
    inspect: questionFiles,
    preload: questionFault(`const link = fs.linkSync
const move = cp.spawnSync
const probe = { links: 0, moves: [] }
fs.linkSync = (from, to) => {
  if (to === ledger && String(from).endsWith('.board-tmp')) probe.links += 1
  return link(from, to)
}
cp.spawnSync = (tool, argv, options) => {
  if (argv.some(arg => String(arg).includes('.board-tmp'))) probe.moves.push({ tool, argv })
  return move(tool, argv, options)
}
process.on('exit', () => fs.writeFileSync(ledger + '.probe', JSON.stringify(probe)))`),
  })
  assert.equal(ran.status, 0, ran.stderr)
  assert.ok(JSON.parse(ran.files['progress-questions.json']).records.length > 0)
  const probe = JSON.parse(ran.files['progress-questions.json.probe'])
  assert.ok(probe.links > 0)
  assert.deepEqual(probe.moves, [])
  assert.ok(!Object.keys(ran.files).some(name => name.endsWith('.board-tmp')))
})

test('a hard-link ledger move leaves both files untouched when another writer placed the ledger first', () => {
  const other = '{"version":99,"writer":"concurrent hard link"}\n'
  const ran = chatRun(['--keys', 'down h'], {
    inspect: questionFiles,
    preload: questionFault(`const link = fs.linkSync
let hasRaced = false
fs.linkSync = (from, to) => {
  if (hasRaced || to !== ledger || !String(from).endsWith('.board-tmp')) return link(from, to)
  hasRaced = true
  const before = fs.readFileSync(from, 'utf8')
  fs.writeFileSync(ledger, ${JSON.stringify(other)})
  try {
    return link(from, to)
  } catch (error) {
    fs.writeFileSync(ledger + '.probe', JSON.stringify({ code: error.code, before, after: fs.readFileSync(from, 'utf8'), target: fs.readFileSync(to, 'utf8') }))
    throw error
  }
}`),
  })
  assert.equal(ran.status, 0, ran.stderr)
  const probe = JSON.parse(ran.files['progress-questions.json.probe'])
  assert.equal(probe.code, 'EEXIST')
  assert.ok(JSON.parse(probe.before).records.length > 0)
  assert.equal(probe.after, probe.before)
  assert.equal(probe.target, other)
  assert.equal(ran.files['progress-questions.json'], other)
  assert.ok(!Object.keys(ran.files).some(name => name.endsWith('.board-tmp')))
  assert.equal(ran.answered, null)
})

test('a ledger move falls back to the move program when the volume has no hard links', () => {
  const ran = chatRun(['--keys', ''], {
    inspect: questionFiles,
    preload: questionFault(`const link = fs.linkSync
const move = cp.spawnSync
const moves = []
fs.linkSync = (from, to) => {
  if (to === ledger && String(from).endsWith('.board-tmp')) throw Object.assign(new Error('no hard links'), { code: 'EPERM' })
  return link(from, to)
}
cp.spawnSync = (tool, argv, options) => {
  if (argv.some(arg => String(arg).includes('.board-tmp'))) moves.push({ tool, argv })
  return move(tool, argv, options)
}
process.on('exit', () => fs.writeFileSync(ledger + '.probe', JSON.stringify(moves)))`),
  })
  assert.equal(ran.status, 0, ran.stderr)
  assert.ok(JSON.parse(ran.files['progress-questions.json']).records.length > 0)
  const moves = JSON.parse(ran.files['progress-questions.json.probe'])
  assert.ok(moves.length > 0)
  for (const { tool, argv } of moves) {
    assert.ok(process.platform === 'win32' ? /powershell\.exe$/i.test(tool) : tool === 'mv')
    assert.ok(argv.some(arg => String(arg).includes('.board-tmp')))
    assert.ok(process.platform === 'win32' ? argv.some(arg => String(arg).startsWith('Move-Item -LiteralPath ')) : argv.includes('-n'))
  }
  assert.ok(!Object.keys(ran.files).some(name => name.endsWith('.board-tmp')))
})

test('a ledger move removes its temp after a success, an existing ledger, the fallback and a temp that could not be removed at once', () => {
  const other = '{"version":99,"writer":"concurrent cleanup"}\n'
  const renames = {}
  for (const mode of ['success', 'existing', 'fallback', 'busy']) {
    const ran = chatRun(['--keys', 'down h'], {
      inspect: questionFiles,
      preload: questionFault(`const link = fs.linkSync
const unlink = fs.unlinkSync
const rename = fs.renameSync
const move = cp.spawnSync
const mode = ${JSON.stringify(mode)}
const probe = { links: 0, moves: 0, unlinks: 0, renames: 0, hasBlocked: false }
let temp
fs.renameSync = (from, to) => {
  if (to === ledger) probe.renames += 1
  return rename(from, to)
}
fs.linkSync = (from, to) => {
  if (to !== ledger || !String(from).endsWith('.board-tmp')) return link(from, to)
  probe.links += 1
  temp = from
  if (mode === 'existing') fs.writeFileSync(ledger, ${JSON.stringify(other)})
  if (mode === 'fallback') throw Object.assign(new Error('no hard links'), { code: 'EPERM' })
  return link(from, to)
}
fs.unlinkSync = file => {
  if (file === temp) {
    probe.unlinks += 1
    if (mode === 'busy' && !probe.hasBlocked) {
      probe.hasBlocked = true
      throw Object.assign(new Error('temp held open'), { code: 'EBUSY' })
    }
  }
  return unlink(file)
}
cp.spawnSync = (tool, argv, options) => {
  if (argv.some(arg => String(arg).includes('.board-tmp'))) probe.moves += 1
  return move(tool, argv, options)
}
process.on('exit', () => fs.writeFileSync(ledger + '.probe', JSON.stringify(probe)))`),
    })
    assert.equal(ran.status, 0, mode + ': ' + ran.stderr)
    if (mode === 'existing') {
      assert.equal(ran.files['progress-questions.json'], other)
      assert.equal(ran.answered, null)
    } else assert.ok(JSON.parse(ran.files['progress-questions.json']).records.length > 0, mode)
    const probe = JSON.parse(ran.files['progress-questions.json.probe'])
    assert.ok(probe.links > 0, mode)
    assert.equal(probe.moves > 0, mode === 'fallback', mode)
    assert.equal(probe.hasBlocked, mode === 'busy', mode)
    if (mode === 'busy') assert.ok(probe.unlinks >= 2)
    assert.ok(!Object.keys(ran.files).some(name => name.endsWith('.board-tmp')), mode)
    renames[mode] = probe.renames
  }
  // The retry after a temp that could not be removed finds its own ledger and writes it no second time.
  assert.equal(renames.busy, renames.success)
})

test('a missing ledger install never replaces a concurrent writer or leaves its own skipped temp', () => {
  const other = '{"version":99,"writer":"concurrent"}\n'
  const ran = chatRun(['--keys', 'down h'], {
    inspect: questionFiles,
    preload: questionFault(`const link = fs.linkSync
fs.linkSync = (from, to) => {
  if (String(from).endsWith('.board-tmp')) throw Object.assign(new Error('no hard links'), { code: 'EPERM' })
  return link(from, to)
}
const native = cp.spawnSync
let raced = false
cp.spawnSync = (tool, argv, options) => {
  if (!raced && argv.some(arg => String(arg).includes('.board-tmp'))) {
    raced = true
    fs.writeFileSync(ledger, ${JSON.stringify(other)})
  }
  return native(tool, argv, options)
}`),
  })
  assert.equal(ran.status, 0, ran.stderr)
  assert.equal(ran.files['progress-questions.json'], other)
  assert.ok(!Object.keys(ran.files).some(name => name.endsWith('.board-tmp')))
  assert.equal(ran.answered, null)
})

test('a failed ledger replace restores the complete temp or keeps it when every move fails', () => {
  const seed = chatRun(['--keys', ''], { inspect: questionFiles })
  assert.equal(seed.status, 0, seed.stderr)
  for (const [hasLinks, isMoveBlocked] of [[true, false], [false, false], [false, true]]) {
    const ran = chatRun(['--keys', 'down h'], {
      file: () => FILE.replace('Per-key limit', 'Per-account limit'), beside: seed.files, inspect: questionFiles,
      preload: questionFault(`const link = fs.linkSync
fs.linkSync = (from, to) => {
  if (!${hasLinks} && String(from).endsWith('.board-tmp')) throw Object.assign(new Error('no hard links'), { code: 'EPERM' })
  return link(from, to)
}
const native = fs.renameSync
fs.renameSync = (from, to) => {
  if (to !== ledger) return native(from, to)
  fs.unlinkSync(ledger)
  throw Object.assign(new Error('synthetic replace failure'), { code: 'EACCES' })
}
const move = cp.spawnSync
let moves = 0
cp.spawnSync = (tool, argv, options) => {
  if (!argv.some(arg => String(arg).includes('.board-tmp'))) return move(tool, argv, options)
  moves += 1
  return ${isMoveBlocked} ? { status: 1 } : move(tool, argv, options)
}
process.on('exit', () => fs.writeFileSync(ledger + '.probe', String(moves)))`),
    })
    assert.equal(Number(ran.files['progress-questions.json.probe']) > 0, !hasLinks)
    if (isMoveBlocked) {
      assert.equal(ran.status, 1)
      assert.equal(ran.files['progress-questions.json'], undefined)
      const complete = Object.entries(ran.files).filter(([name]) => name.endsWith('.board-tmp'))
      assert.ok(complete.length > 0)
      assert.ok(complete.every(([, text]) => JSON.parse(text).records.some(row => row.words.includes('Per-account'))))
    } else {
      assert.equal(ran.status, 0, ran.stderr)
      assert.ok(JSON.parse(ran.files['progress-questions.json']).records.some(row => row.words.includes('Per-account')))
      assert.ok(!Object.keys(ran.files).some(name => name.endsWith('.board-tmp')))
    }
  }
})

test('--chat remains read-only beside interactive flags even with a torn question ledger', () => {
  for (const torn of ['{', '{"version":1}\0']) {
    const ran = chatRun(['--chat', '--watch', '--serve', '--keys', 'down h'], { beside: { 'progress-questions.json': torn }, inspect: questionFiles })
    assert.equal(ran.status, 0, ran.stderr)
    assert.deepEqual(ran.files, { 'progress-questions.json': torn })
    assert.deepEqual([ran.modified, ran.wrote, ran.served], [[], [], []])
  }
})

const CHAT_PROGRESS = home => `# Progress

## api-gateway
<!-- auto session=a1b2c3d4 agent=codex state=waiting updated=${WAITING_AT} -->
### Rate-limit the public endpoints
- [x] Added the token bucket middleware
- [?] Per-key limit — 100 or 300 a minute?
- [ ] Write the limit tests
<!-- /auto session=a1b2c3d4 -->

## docs-site
<!-- auto session=b2c3d4e5 agent=gemini state=working updated=${WRITTEN_AT} -->
### Fix the broken links
- [x] Read the list of pages
- [~] Open ${join(home, 'site', 'links.md')}, set OPENAI_API_KEY=sk-test1234567890abcdef and check https://ci.example.com/run?t=abc123&page=2
<!-- /auto session=b2c3d4e5 -->
`

test('--chat prints the board as plain text and starts nothing: no page, no browser, no link, no file written', () => {
  // --serve beside it would start a page and print its address; --chat comes first.
  for (const args of [['--chat'], ['--chat', '--serve'], ['--serve', '--chat', '--lan'], ['--chat', '--watch'], ['--chat', '--html'], ['--chat', '--keys', 'down x']]) {
    const ran = chatRun(args, { file: CHAT_PROGRESS })
    assert.equal(ran.status, 0, ran.stderr)
    assert.ok(ran.stdout.startsWith('Progress  ● 1 waiting  ▸ 1 in progress'), ran.stdout)
    assert.ok(ran.stdout.includes('● Waiting on you\n  api-gateway · codex › Rate-limit the public endpoints\n    [Choose] Per-key limit — 100 or 300 a minute?\n'), ran.stdout)
    assert.ok(ran.stdout.includes('\n▸ docs-site › Fix the broken links — next Open ~'), ran.stdout)
    assert.ok(ran.stdout.includes('set OPENAI_API_KEY=••• and check https://ci.example.com/run?page=2'), ran.stdout)
    assert.ok(!/127\.0\.0\.1|localhost|[?]t=|\u001b|board you can click/i.test(ran.stdout), ran.stdout)
    assert.equal(ran.stderr, '')
    assert.deepEqual([ran.wrote, ran.served], [[], []])
  }
})

test('--chat hides the home folder, with a space in its name, and the credentials it knows, in everything it prints', () => {
  const ran = chatRun(['--chat'], { file: CHAT_PROGRESS })
  const home = ran.home
  assert.ok(home.includes('Jane Doe'))
  assert.ok(!ran.stdout.includes(home) && !ran.stdout.includes('Jane Doe'), ran.stdout)
  assert.ok(!ran.stdout.includes('sk-test') && !ran.stdout.includes('abc123'), ran.stdout)
  // The file it cannot read is told in the same plain text, with its path hidden as well.
  const unreadable = chatRun(['--chat'], { isFolder: true })
  assert.equal(unreadable.status, 1)
  assert.ok(unreadable.stdout.includes(EN.fileProgress) && unreadable.stdout.includes(EN.storageIsFolder) && !unreadable.stdout.includes('progress.md'), unreadable.stdout)
  // It only reads: it does not say, as the board does after a write, that files may already have changed.
  assert.ok(unreadable.stdout.includes('nothing was changed') && !/may already have changed/.test(unreadable.stdout), unreadable.stdout)
  assert.ok(!unreadable.stdout.includes(unreadable.home) && !unreadable.stdout.includes('Jane Doe') && !unreadable.stderr.includes('Jane Doe'), unreadable.stdout + unreadable.stderr)
})

test('--chat keeps ordinary key and token budget text readable while hiding synthetic credentials', () => {
  const long = 'abcdef0123456789abcdef0123456789'
  const ran = chatRun(['--chat'], { file: () => `## synthetic
### Per-key limit — key: 100
- [~] daily token: 5
### Private credentials
- [~] key=short-value token: ghp_abc123 password: hunter2 key: ${long} key: hunter3 2FA token: 482913
` })
  assert.equal(ran.status, 0, ran.stderr)
  assert.ok(ran.stdout.includes('Per-key limit — key: 100') && ran.stdout.includes('daily token: 5'), ran.stdout)
  assert.ok(ran.stdout.includes('key=••• token: ••• password: ••• key: ••• key: ••• 2FA token: •••'), ran.stdout)
  for (const secret of ['short-value', 'ghp_abc123', 'hunter2', long, 'hunter3', '482913']) assert.ok(!ran.stdout.includes(secret), ran.stdout)
  assert.deepEqual([ran.wrote, ran.modified, ran.served], [[], [], []])
})

test('--chat that fails for a reason that is no file says so in one plain line with the home folder hidden, never as a stack trace', () => {
  // The journal call is made to throw an error that names the home folder, as a bug in it might.
  const call = 'doneToday(journalToday('
  assert.ok(BOARD_SCRIPT.includes(call), 'the call this test breaks is no longer in the script')
  const broken = script => script.replace(call, '((...rest) => { throw new TypeError("cannot go on in " + process.env.HOME + "/notes.md") })(journalToday(')
  for (const [lang, start] of [['en', 'The board could not be shown (cannot go on in ~/notes.md).'], ['zh-TW', '看板顯示不出來（cannot go on in ~/notes.md）。']]) {
    const ran = chatRun(['--chat', '--lang', lang], { file: CHAT_PROGRESS, change: broken })
    assert.equal(ran.status, 1, ran.stderr)
    assert.ok(ran.stdout.startsWith(start), ran.stdout)
    assert.equal(ran.stdout.trimEnd().split('\n').length, 1, ran.stdout)
    assert.ok(!ran.stdout.includes('Jane Doe') && !ran.stdout.includes(ran.home), ran.stdout)
    // No stack trace on either stream: it would carry the folders of the script and of the home.
    assert.ok(!/\n\s+at |board-chat-|node:internal|Error:/.test(ran.stdout + ran.stderr), ran.stdout + ran.stderr)
    assert.equal(ran.stderr, '')
    assert.deepEqual([ran.wrote, ran.served], [[], []])
  }
})

test('--chat hides a token in a waiting reply before its question is picked, so no piece of it reaches the chat', () => {
  const reply = (session, answer) => JSON.stringify({ session_id: session, cwd: '/h/.openclaw/workspace', last_assistant_message: answer })
  const token = ['ghp', '16C7e42F292c6912E7710c838347Ae178B4a'].join('_')
  const ran = chatRun(['--chat'], {
    file: CHAT_PROGRESS,
    inbox: {
      'openclaw-turn-2-1.json': reply('o1', `Done.\n\nShould I set it to ${token} in CI?`),
      'openclaw-turn-3-1.json': reply('o2', `Should I use postgres://app:${'x'.repeat(100)}/K7MDENG@dbhost as the URL for the staging database?`),
    },
  })
  assert.equal(ran.status, 0, ran.stderr)
  assert.ok(ran.stdout.includes('Should I set it to ••• in CI?'), ran.stdout)
  assert.ok(ran.stdout.includes('Should I use postgres://•••@dbhost as the URL for the staging database?'), ran.stdout)
  // Not a piece of it, nor the token with its underscores taken out.
  for (const leak of [token.slice(4, 14), token.replace(/_/g, ''), 'xxxx', 'K7MDENG']) assert.ok(!ran.stdout.includes(leak), leak + '\n' + ran.stdout)
})

test('--chat includes pending progress without claiming an empty board or mutating its sources', () => {
  for (const [lang, heading, empty] of [['en', 'Unprocessed reports', 'No work in progress right now.'], ['zh-TW', '尚未整理的回報', '目前沒有進行中的工作。'], ['zh-CN', '尚未整理的汇报', '目前没有进行中的工作。']]) {
    const ran = chatRun(['--chat', '--serve', '--lang', lang], {
      file: () => '# Progress\n',
      inbox: { 'codex-turn-1792152000-1.json': JSON.stringify({ session_id: 'chat-progress-1', cwd: '/work/export', last_assistant_message: 'Export validation finished; packaging next. token=synthetic-secret' }) },
    })
    assert.equal(ran.status, 0, ran.stderr)
    assert.ok(ran.stdout.includes(heading) && ran.stdout.includes('export · codex'), ran.stdout)
    assert.ok(ran.stdout.includes('Export validation finished; packaging next.'), ran.stdout)
    assert.ok(!ran.stdout.includes(empty) && !ran.stdout.includes('synthetic-secret'), ran.stdout)
    assert.ok(!ran.stdout.includes('chat-progress-1') && !ran.stdout.includes('127.0.0.1'), ran.stdout)
    assert.deepEqual([ran.wrote, ran.modified, ran.served], [[], [], []])
    assert.ok(ran.stdout.length <= 3500)
  }
})

test('--chat does not duplicate a claimed digest or mistake a fresh heartbeat for processing', () => {
  const source = Date.parse('2026-10-16T12:00:00Z')
  const body = JSON.stringify({ session_id: 'chat-progress-1', cwd: '/work/export', last_assistant_message: 'Validation finished; package next.' })
  for (const isClaimed of [true, false]) {
    const original = `codex-turn-${source}-1.json`
    const name = isClaimed ? `${original}.digestowner-${(source + 500).toString(36)}-1.taking` : original
    const ran = chatRun(['--chat'], {
      file: () => `## export\n<!-- auto session=12345678 agent=codex resume=chat-progress-1 state=working updated=${new Date(source + 1000).toISOString()} -->\n### Export package\n- [~] Package next\n<!-- /auto session=12345678 -->\n`,
      inbox: { [name]: body },
      change: script => `Date.now = () => ${source + 2000}\n${script}`,
    })
    assert.equal(ran.status, 0, ran.stderr)
    assert.equal(ran.stdout.includes('Validation finished; package next.'), !isClaimed, ran.stdout)
    assert.equal(ran.stdout.includes('Unprocessed reports'), !isClaimed, ran.stdout)
    assert.equal(ran.stdout.split('› Export package').length - 1, 1, ran.stdout)
    assert.deepEqual([ran.wrote, ran.modified, ran.served], [[], [], []])
  }
})

for (const kind of ['future', 'unsafe-order', 'unknown-source', 'unbound-session']) test(`--chat keeps unprocessed reports and questions after ${kind} prompt metadata`, () => {
  const now = Date.now(), source = now - 2000
  const report = kind === 'unknown-source' ? 'codex-turn-no-clock-1.json' : `codex-turn-${source}-1.json`
  const promptAt = kind === 'future' ? now + 86400000 : kind === 'unsafe-order' ? Number.MAX_SAFE_INTEGER : now
  const prompt = `codex-prompt-${promptAt}-2.json`
  for (const answer of ['Validation finished; packaging next.', 'Ship it to staging now?']) {
    const ran = chatRun(['--chat'], {
      file: () => '# Progress\n',
      inbox: {
        [report]: JSON.stringify({ session_id: 'pending-preview', cwd: '/work/export', last_assistant_message: answer }),
        [prompt]: JSON.stringify({ session_id: 'pending-preview', prompt: 'PRIVATE_NEW_INPUT', last_assistant_message: 'PRIVATE_FAKE_REPLY?', transcript_path: '/synthetic/not-read.jsonl' }),
      },
      inboxTimes: { [report]: now - 100, [prompt]: now },
    })
    assert.equal(ran.status, 0, ran.stderr)
    assert.ok(ran.stdout.includes(answer), ran.stdout)
    assert.ok(!ran.stdout.includes('No work in progress right now.'), ran.stdout)
    assert.ok(!ran.stdout.includes('PRIVATE_') && !ran.stdout.includes('not-read'), ran.stdout)
    assert.deepEqual([ran.wrote, ran.modified, ran.served], [[], [], []])
  }
})

test('--chat shows pending metadata without forwarding a raw user prompt', () => {
  const ran = chatRun(['--chat'], {
    file: () => '# Progress\n',
    inbox: { 'codex-turn-1792152000-1.json': JSON.stringify({ session_id: 'chat-progress-1', cwd: '/work/export', prompt: 'Private original request' }) },
  })
  assert.equal(ran.status, 0, ran.stderr)
  assert.ok(ran.stdout.includes('export · codex') && ran.stdout.includes('No progress summary yet'), ran.stdout)
  assert.ok(!ran.stdout.includes('Private original request'), ran.stdout)
  assert.deepEqual([ran.wrote, ran.modified, ran.served], [[], [], []])
})

test('--chat leaves out a question marked answered, and a damaged answered list drops none', () => {
  const answered = JSON.stringify({ answered: ['a1b2c3d4 2 Per-key limit — 100 or 300 a minute?'] })
  const hidden = chatRun(['--chat'], { file: CHAT_PROGRESS, beside: { 'progress-answered.json': answered } })
  assert.ok(hidden.stdout.startsWith('Progress  ● 0 waiting'), hidden.stdout)
  assert.ok(!hidden.stdout.includes('Per-key limit') && !hidden.stdout.includes('Waiting on you'), hidden.stdout)
  assert.ok(hidden.stdout.includes('✓ Nothing needs you right now\n1 answered, hidden\n'), hidden.stdout)
  for (const broken of ['{', '', 'not json at all', '{"answered": "a1b2c3d4 2 Per-key limit — 100 or 300 a minute?"}', '{"answered": [1, null]}']) {
    const shown = chatRun(['--chat'], { file: CHAT_PROGRESS, beside: { 'progress-answered.json': broken } })
    assert.ok(shown.stdout.startsWith('Progress  ● 1 waiting'), `${broken}\n${shown.stdout}`)
    assert.ok(shown.stdout.includes('[Choose] Per-key limit — 100 or 300 a minute?'), `${broken}\n${shown.stdout}`)
    // Reading it did not write over it.
    assert.deepEqual(shown.wrote, [])
  }
})

test('--chat names what was done today from the journal, and keeps to one message however long the board is', () => {
  const pad = n => String(n).padStart(2, '0')
  const now = new Date()
  const stamp = (date, hour, minute) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(hour)}:${pad(minute)}`
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1)
  const month = `${now.getFullYear()}-${pad(now.getMonth() + 1)}`
  const journal = `# Journal\n- ${stamp(now, 0, 0)} · docs-site · Fix the broken links · Read the list\n- ${stamp(yesterday, 23, 59)} · docs-site · Fix the broken links · Old step\n`
  const tasks = Array.from({ length: 80 }, (_, index) => `### Task ${pad(index + 1)} with a title that runs on a little\n- [~] Step two for task ${pad(index + 1)}, which takes a while to describe\n- [ ] Step three\n`).join('\n')
  const ran = chatRun(['--chat'], { file: home => `${CHAT_PROGRESS(home)}\n## big-project\n${tasks}`, beside: { [`progress-journal-${month}.md`]: journal } })
  assert.ok(ran.stdout.length <= 3500, String(ran.stdout.length))
  assert.ok(/\n\n\+\d+ more\n$/.test(ran.stdout), ran.stdout.slice(-200))
  // The questions stay when the tasks are cut.
  assert.ok(ran.stdout.includes('Per-key limit'), ran.stdout)
  const small = chatRun(['--chat'], { file: CHAT_PROGRESS, beside: { [`progress-journal-${month}.md`]: journal } })
  assert.ok(small.stdout.includes('\n\n  ✓ docs-site · Fix the broken links: Read the list\n'), small.stdout)
  assert.ok(!small.stdout.includes('Old step') && !/more\n$/.test(small.stdout), small.stdout)
  assert.ok(small.stdout.startsWith('Progress  ● 1 waiting  ▸ 1 in progress  ⚑ 0 due soon  ✓ 1 done today'), small.stdout)
  // In the language the board script was written for, or --lang.
  assert.ok(chatRun(['--chat', '--lang', 'zh-CN'], { file: CHAT_PROGRESS }).stdout.startsWith('进度  ● 1 等你'))
})

// Only the named filesystem calls fail, injected before the bundled script loads; not a real
// permission or disk failure.
for (const isSettled of [false, true]) test(isSettled ? 'a press failure redraws the board after the question snapshot settles' : 'a press on the board names an answered list it cannot read or replace, with its error, and never writes over it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'board-'))
  try {
    const path = join(dir, 'progress.md')
    const list = join(dir, 'progress-answered.json')
    writeFileSync(path, FILE)
    mkdirSync(join(dir, 'progress-inbox'))
    const held = JSON.stringify({ answered: ['c0ffee12 1 Ship it, OK?'] })
    writeFileSync(list, held)
    const script = join(dir, 'agent-board.mjs')
    writeFileSync(script, `globalThis.AGENT_BOARD = ${JSON.stringify({ path, lang: 'en' })}\n${BOARD_SCRIPT}`)
    const preload = join(dir, 'fault.cjs')
    const events = join(dir, 'fault-events.txt')
    let clock = Date.now()
    const play = fault => {
      clock += 10000
      writeFileSync(events, '')
      writeFileSync(preload, `const fs = require('node:fs')
const { syncBuiltinESMExports } = require('node:module')
let now = ${clock}
Date.now = () => now
const clockRead = fs.readFileSync
fs.readFileSync = (file, ...rest) => {
  const value = clockRead(file, ...rest)
  if (String(file) === ${JSON.stringify(list)}) now = ${clock} + ${isSettled ? 2000 : 0}
  return value
}
const inPress = () => new Error().stack?.split('\\n').some(line => /^\\s+at act \\(/.test(line))
const record = code => fs.appendFileSync(${JSON.stringify(events)}, code + '\\n')
${fault}
syncBuiltinESMExports()`)
      return spawnSync(process.execPath, ['-r', preload, script, '--keys', 'h'], { encoding: 'utf8', timeout: 10000, env: { ...process.env, CLAUDE_PROGRESS_FILE: '', NO_COLOR: '1' } })
    }
    // A settled view can migrate this list before the press. Scope the fault to
    // the action's stack instead of a read count, and exercise both clock phases.
    const faults = [
      [`const original = fs.readFileSync\nlet isFailed = false\nfs.readFileSync = (file, ...rest) => { if (!isFailed && String(file) === ${JSON.stringify(list)} && inPress()) { isFailed = true; record('EACCES'); throw Object.assign(new Error('injected read failure'), { code: 'EACCES' }) } return original(file, ...rest) }`, 'EACCES'],
      [`const original = fs.renameSync\nfs.renameSync = (from, to) => { if (String(to) === ${JSON.stringify(list)} && inPress()) { record('EIO'); throw Object.assign(new Error('injected rename failure'), { code: 'EIO' }) } return original(from, to) }`, 'EIO'],
    ]
    for (const [fault, code] of faults) {
      const out = play(fault)
      const said = out.stdout + out.stderr
      assert.equal(out.status, 1, said)
      assert.ok(said.includes('progress-answered.json') && said.includes(code === 'EACCES' ? EN.storageUnreadable : EN.storageUnknown) && !said.includes(list), said)
      assert.ok(!said.includes('Hidden:'), said)
      // The board is drawn after the press, with the question still on it.
      assert.ok(out.stdout.includes('Per-key limit'), said)
      const injected = readFileSync(events, 'utf8').trim().split('\n')
      assert.ok(injected.length > 0 && injected.every(event => event === code), said)
      assert.equal(readFileSync(list, 'utf8'), held)
      assert.ok(!readdirSync(dir).some(name => name.endsWith('.board-tmp')))
    }
    // Once it can be read and replaced, the same press hides the question and keeps the old mark.
    const out = play('')
    assert.equal(out.status, 0, out.stdout + out.stderr)
    assert.equal(readFileSync(events, 'utf8'), '')
    const answered = JSON.parse(readFileSync(list, 'utf8')).answered
    assert.deepEqual([answered.length, answered[0], /^question:[a-f0-9]{64}:\d+$/.test(answered[1])], [2, 'c0ffee12 1 Ship it, OK?', true])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('CLI ticks rotate a full journal, chat reads the last part, and archive retries find earlier entries', () => {
  const at = Date.UTC(2026, 9, 17, 12)
  const month = `${new Date(at).getFullYear()}-${String(new Date(at).getMonth() + 1).padStart(2, '0')}`
  const journal = `progress-journal-${month}.md`
  const nextJournal = `progress-journal-${month}-2.md`
  const archive = `progress-archive-${month}.md`
  const file = '## Synthetic\n### Synthetic work\n- [ ] Verify rotation\n'
  const inspect = dir => ({ files: Object.fromEntries(readdirSync(dir).filter(name => name.endsWith('.md')).map(name => [name, readFileSync(join(dir, name), 'utf8')])) })
  const change = script => `Date.now = () => ${at}\n${script}`
  const full = 'x'.repeat(1048576)
  const ticked = chatRun(['--keys', 'x'], { file: () => file, beside: { [journal]: full }, change, inspect })
  assert.equal(ticked.status, 0, ticked.stdout + ticked.stderr)
  assert.equal(ticked.files[journal], full)
  assert.ok(ticked.files['progress.md'].includes('- [x] Verify rotation'))
  assert.ok(ticked.files[nextJournal].includes('Synthetic · Synthetic work · Verify rotation'))
  const chat = chatRun(['--chat'], { file: () => ticked.files['progress.md'], beside: { [journal]: full, [nextJournal]: ticked.files[nextJournal] }, change })
  assert.equal(chat.status, 0, chat.stdout + chat.stderr)
  assert.match(chat.stdout, /✓ 1 done today/)
  assert.ok(chat.stdout.includes('Synthetic work: Verify rotation'), chat.stdout)
  const saved = chatRun(['--keys', 'a'], { file: () => file, change, inspect })
  assert.equal(saved.status, 0, saved.stdout + saved.stderr)
  const entry = saved.files[archive]
  assert.ok(entry.includes('### Synthetic work'))
  // Padding precedes the saved entry so its task still ends at the end of the file.
  const earlier = `${'x'.repeat(1048576 - Buffer.byteLength(entry) - 1)}\n${entry}`
  assert.equal(Buffer.byteLength(earlier), 1048576)
  const savedEntry = entry.split('\n\n').find(part => part.includes('### Synthetic work'))
  const boardHash = createHash('sha256').update(file).digest('hex')
  const retried = chatRun(['--keys', 'a'], { file: () => file, beside: { [archive]: earlier, 'progress-archive.pending': JSON.stringify({ version: 1, boardHash, entries: [{ entry: savedEntry, held: 0, boardHash }] }) + '\n' }, change, inspect })
  assert.equal(retried.status, 0, retried.stdout + retried.stderr)
  assert.equal(retried.files[archive], earlier)
  assert.ok(!retried.files['progress.md'].includes('### Synthetic work'))
  assert.ok(!retried.files[`progress-archive-${month}-2.md`]?.includes('### Synthetic work'))
})

test('keys played on the board tick a hand-kept step, archive a stopped block, and leave a line in the journal', () => {
  const dir = mkdtempSync(join(tmpdir(), 'board-'))
  try {
    const path = join(dir, 'progress.md')
    writeFileSync(path, `${FILE}
## Job search
### Fabrikam fellowship
- [x] Draft the statement
- [ ] Ask two referees

## docs-site
<!-- auto session=b2c3d4e5 agent=gemini state=ended updated=${ENDED_AT} -->
### Fix the broken links
- [ ] Fix them
<!-- /auto session=b2c3d4e5 -->
`)
    const script = join(dir, 'agent-board.mjs')
    writeFileSync(script, `globalThis.AGENT_BOARD = ${JSON.stringify({ path, lang: 'en' })}\n${BOARD_SCRIPT}`)
    const play = keys => execFileSync(process.execPath, [script, '--keys', keys], { env: { ...process.env, CLAUDE_PROGRESS_FILE: '', NO_COLOR: '1' }, encoding: 'utf8' })
    // The question first, then the due-free task, then the stopped block.
    const ticked = play('down x')
    assert.ok(ticked.includes('Done: “Ask two referees”.'), ticked)
    assert.ok(readFileSync(path, 'utf8').includes('- [x] Ask two referees'))
    const journal = readdirSync(dir).find(name => name.includes('-journal-'))
    assert.ok(journal && readFileSync(join(dir, journal), 'utf8').includes('Job search · Fabrikam fellowship · Ask two referees'))
    const archived = play('i down a')
    assert.ok(archived.includes('Archived “Fix the broken links”.'), archived)
    assert.ok(!readFileSync(path, 'utf8').includes('b2c3d4e5'))
    const archive = readdirSync(dir).find(name => name.includes('-archive-'))
    assert.ok(archive && readFileSync(join(dir, archive), 'utf8').includes('### Fix the broken links'))
    // The other agent's block and its question are untouched.
    assert.ok(readFileSync(path, 'utf8').includes('session=a1b2c3d4 agent=codex state=waiting'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('another session writing while the board ticks or archives loses neither the tick nor the archived block', () => {
  const dir = mkdtempSync(join(tmpdir(), 'board-'))
  try {
    const path = join(dir, 'progress.md')
    const file = `${FILE}
## Job search
### Fabrikam fellowship
- [x] Draft the statement
- [ ] Ask two referees

## docs-site
<!-- auto session=b2c3d4e5 agent=gemini state=ended updated=${ENDED_AT} -->
### Fix the broken links
- [ ] Fix them
<!-- /auto session=b2c3d4e5 -->
`
    // Right after the board's first rename over progress.md, a Claude Code session writes its
    // own block, so the board's read-back differs and it tries again on the newer text.
    const preload = join(dir, 'other-session.cjs')
    writeFileSync(preload, `const fs = require('node:fs')
const { syncBuiltinESMExports } = require('node:module')
const real = fs.renameSync
let done = false
fs.renameSync = (from, to) => {
  real(from, to)
  if (!done && String(to).endsWith('progress.md')) {
    done = true
    fs.writeFileSync(to, fs.readFileSync(to, 'utf8').replace(${JSON.stringify(`updated=${WAITING_AT}`)}, ${JSON.stringify(`updated=${WRITTEN_AT}`)}))
  }
}
syncBuiltinESMExports()
`)
    const script = join(dir, 'agent-board.mjs')
    writeFileSync(script, `globalThis.AGENT_BOARD = ${JSON.stringify({ path, lang: 'en' })}\n${BOARD_SCRIPT}`)
    const play = keys => execFileSync(process.execPath, ['-r', preload, script, '--keys', keys], { env: { ...process.env, CLAUDE_PROGRESS_FILE: '', NO_COLOR: '1' }, encoding: 'utf8' })
    writeFileSync(path, file)
    const ticked = play('down x')
    assert.ok(ticked.includes('Done: “Ask two referees”.'), ticked)
    assert.ok(readFileSync(path, 'utf8').includes('- [x] Ask two referees'))
    assert.ok(readFileSync(path, 'utf8').includes(`updated=${WRITTEN_AT}`))
    const journal = readdirSync(dir).find(name => name.includes('-journal-'))
    assert.ok(journal && readFileSync(join(dir, journal), 'utf8').includes('Ask two referees'))
    writeFileSync(path, file)
    const archived = play('i down down a')
    assert.ok(archived.includes('Archived “Fix the broken links”.'), archived)
    assert.ok(!readFileSync(path, 'utf8').includes('b2c3d4e5'))
    const archive = readdirSync(dir).find(name => name.includes('-archive-'))
    const kept = archive ? readFileSync(join(dir, archive), 'utf8') : ''
    assert.equal(kept.split('### Fix the broken links').length - 1, 1, kept)
    assert.ok(!readdirSync(dir).some(name => name.endsWith('.board-tmp')))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// The real --watch key handler on a pretend terminal: the file is changed (or not) right after
// the first screen is drawn, and the keys arrive before the next 2-second redraw, the way a press
// does when an agent writes between a draw and a key.
const watchPress = (initial, replacement, keys, args = [], rows = 0) => {
  const dir = mkdtempSync(join(tmpdir(), 'board-watch-'))
  try {
    const path = join(dir, 'progress.md')
    const script = join(dir, 'agent-board.mjs')
    const preload = join(dir, 'preload.mjs')
    writeFileSync(path, initial)
    writeFileSync(script, `globalThis.AGENT_BOARD = ${JSON.stringify({ path, lang: 'en' })}\n${BOARD_SCRIPT}`)
    writeFileSync(preload, `import fs from 'node:fs'
Object.defineProperty(process.stdin, 'isTTY', { value: true })
process.stdin.setRawMode = () => {}
// The board draws only on a terminal; a pipe gets it once as plain text.
Object.defineProperty(process.stdout, 'isTTY', { value: true })
${rows > 0 ? `Object.defineProperty(process.stdout, 'rows', { value: ${rows} })\n` : ''}const write = process.stdout.write.bind(process.stdout)
let drawn = false
process.stdout.write = function (text, ...rest) {
  const result = write(text, ...rest)
  if (!drawn && String(text).startsWith('\\x1b[H')) {
    drawn = true
    fs.writeFileSync(${JSON.stringify(path)}, ${JSON.stringify(replacement)})
    queueMicrotask(() => {
      for (const key of ${JSON.stringify(keys)}) process.stdin.emit('data', key)
      process.stdin.emit('data', 'q')
    })
  }
  return result
}
`)
    const out = execFileSync(process.execPath, ['--import', pathToFileURL(preload).href, script, '--watch', ...args], { env: { ...process.env, CLAUDE_PROGRESS_FILE: '', NO_COLOR: '1' }, encoding: 'utf8', timeout: 10_000 })
    return { out, after: readFileSync(path, 'utf8'), dir }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
}

const LINE_CHANGED = 'That line just changed; check the one chosen now and press again.'

test('--watch into a pipe prints the board once as plain text', { timeout: 30_000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'board-watch-pipe-'))
  try {
    const path = join(dir, 'progress.md')
    const script = join(dir, 'agent-board.mjs')
    const updated = new Date().toISOString().replace(/\.\d+Z$/, 'Z')
    writeFileSync(path, `# Progress\n\n## docs-site\n<!-- auto session=a1b2c3d4 agent=codex state=waiting updated=${updated} -->\n### Ship the synthetic docs\n- [?] Publish them to staging, OK?\n<!-- /auto session=a1b2c3d4 -->\n\n## sample-api\n<!-- auto session=e5f6a7b8 agent=claude state=working updated=${updated} -->\n### Add a synthetic health check\n- [~] Write the handler\n<!-- /auto session=e5f6a7b8 -->\n`)
    writeFileSync(script, `globalThis.AGENT_BOARD = ${JSON.stringify({ path, lang: 'en' })}\n${BOARD_SCRIPT}`)
    const { NO_COLOR: _none, FORCE_COLOR: _force, ...env } = process.env
    // It returns by itself: no redraw loop, nothing waits for keys.
    const plain = spawnSync(process.execPath, [script, '--watch'], { encoding: 'utf8', timeout: 10_000, windowsHide: true, env: { ...env, CLAUDE_PROGRESS_FILE: '' } })
    assert.equal(plain.status, 0, plain.stderr)
    assert.ok(!plain.stdout.includes('\u001b'), JSON.stringify(plain.stdout))
    assert.ok(!plain.stdout.includes(EN.boardWatching), plain.stdout)
    assert.equal(plain.stdout.split(EN.paneTitle).length - 1, 1, plain.stdout)
    for (const words of ['Publish them to staging, OK?', 'Add a synthetic health check', 'Codex', 'Claude Code']) assert.ok(plain.stdout.includes(words), plain.stdout)
    // FORCE_COLOR paints it for `| less -R`, still with no screen codes.
    const painted = spawnSync(process.execPath, [script, '--watch'], { encoding: 'utf8', timeout: 10_000, windowsHide: true, env: { ...env, CLAUDE_PROGRESS_FILE: '', FORCE_COLOR: '1' } })
    assert.equal(painted.status, 0, painted.stderr)
    assert.match(painted.stdout, /\u001b\[1;38;5;\d+m/)
    assert.ok(!/\u001b\[(?:2J|H|\?1049h|\?25l)/.test(painted.stdout), JSON.stringify(painted.stdout))
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('terminal Confirm done finishes every open step and refuses changes below the next step', () => {
  const file = '## Synthetic\n### Finish the task\n- [ ] First\n- [~] Later\n- [>] Running\n- [!] Blocked\n- [-] Canceled\n- [x] Already done\n'
  const done = watchPress(file, file, ['d'])
  assert.match(done.out, /Confirmed “Finish the task” done\./)
  assert.equal(done.after, file.replace(/\[(?: |~|>|!)\]/g, '[x]'))
  const changed = file.replace('Later', 'Changed later step')
  const refused = watchPress(file, changed, ['d'])
  assert.match(refused.out, /That line just changed/)
  assert.equal(refused.after, changed)
})

test('the terminal board archives with a only the block it drew: another session’s block under the same title is left alone and named as changed', { timeout: 30_000 }, () => {
  const updated = ago(20 * 60 * 60 * 1000)
  const initial = `# Progress\n\n## synthetic\n<!-- auto session=a1b2c3d4 agent=codex state=ended updated=${updated} -->\n### Synthetic same-title task\n- [ ] Keep this task\n<!-- /auto session=a1b2c3d4 -->\n`
  const replacement = initial.replaceAll('a1b2c3d4', 'd4e5f6a7')
  const refused = watchPress(initial, replacement, ['a'], ['--all'])
  assert.equal(refused.after, replacement)
  assert.ok(refused.out.includes(LINE_CHANGED), refused.out)
  assert.ok(!refused.out.includes('Archived'), refused.out)
  // The block that was drawn, still there, goes to the archive as before.
  const archived = watchPress(initial, initial, ['a'], ['--all'])
  assert.ok(archived.out.includes('Archived “Synthetic same-title task”.'), archived.out)
  assert.ok(!archived.after.includes('a1b2c3d4'))
})

test('the terminal board ticks with x only the step it drew: a step that became next since is named as changed and left open', { timeout: 30_000 }, () => {
  const initial = `# Progress\n\n## synthetic\n### Synthetic manual task\n- [ ] Step one\n- [ ] Step two\n`
  const replacement = `# Progress\n\n## synthetic\n### Synthetic manual task\n- [x] Step one\n- [ ] Step two\n`
  const refused = watchPress(initial, replacement, ['x'])
  assert.ok(refused.out.split('\u001b[H')[1].includes('Step one'))
  assert.equal(refused.after, replacement)
  assert.ok(refused.out.includes(LINE_CHANGED), refused.out)
  // Nothing changed between the draw and the key: the step shown is ticked.
  const ticked = watchPress(initial, initial, ['x'])
  assert.ok(ticked.after.includes('- [x] Step one') && ticked.after.includes('- [ ] Step two'), ticked.after)
  assert.ok(ticked.out.includes('Done: “Step one”.'), ticked.out)
})

test('the terminal board archives with a only the hand-kept task it drew: once the first of two with the same words has gone, the one that took its key is left and named as changed', { timeout: 30_000 }, () => {
  const initial = `# Progress\n\n## Home\n### Weekly review\n- [ ] Write notes\n\n### Weekly review\n- [x] Call Bob\n- [ ] Write notes\n`
  const replacement = `# Progress\n\n## Home\n### Weekly review\n- [x] Call Bob\n- [ ] Write notes\n`
  const refused = watchPress(initial, replacement, ['a'])
  assert.equal(refused.after, replacement)
  assert.ok(refused.out.includes(LINE_CHANGED), refused.out)
  assert.ok(!refused.out.includes('Archived'), refused.out)
  // Nothing gone since the draw: the first one is archived, and only it.
  const archived = watchPress(initial, initial, ['a'])
  assert.ok(archived.out.includes('Archived “Weekly review”.'), archived.out)
  assert.equal(archived.after.split('### Weekly review').length - 1, 1, archived.after)
  assert.ok(archived.after.includes('Call Bob'), archived.after)
})

test('the terminal board watch view scrolls to follow the selection', { timeout: 30_000 }, () => {
  const tasks = Array.from({ length: 15 }, (_, i) => `### Task ${(i + 1).toString().padStart(2, '0')}\n- [ ] Step\n`).join('\n')
  const initial = `# Progress\n\n## synthetic\n${tasks}`
  const keys = Array.from({ length: 14 }, () => 'j')
  const scrolled = watchPress(initial, initial, keys, [], 10)
  const last = scrolled.out.split('\u001b[H').filter(Boolean).at(-1) ?? ''
  assert.ok(last.includes('Task 15'), 'the selected task must be visible on screen')
  assert.ok(!last.includes('Task 01'), 'earlier tasks must have scrolled off')
})

// The page's server, started the way `--serve` starts it in the background, on a synthetic
// progress.md: a closed Grok session with a question, a hand-kept task one step from done and
// a finished Gemini block. AGENT_BOARD_GROK stands in for Grok Build.
const GROK_ID = '01a14a94-0dee-7543-8208-991a4266a1da'

// Where the board script keeps a running page's address: in the folder for running programs
// (XDG_RUNTIME_DIR, here one of the test's own), named for the progress.md it serves.
const servedAt = (run, path) => join(process.platform === 'win32' ? join(run, 'agent-board') : run, `agent-board-${createHash('sha256').update(path).digest('hex').slice(0, 16)}.json`)

// These fixtures stand for an address written by an older, trusted server. A broad legacy
// file has its own refusal test and must not be made trusted merely by moving it.
const addressFixture = (file, text) => {
  writeFileSync(file, text)
  if (process.platform !== 'win32') return
  const system = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32')
  // /grant:r retains unrelated explicit grants. A trusted synthetic legacy file needs a
  // fresh DACL, including on a CI account whose default file grants are explicit.
  execFileSync(join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command',
    "$ErrorActionPreference = 'Stop'; $PSModuleAutoLoadingPreference = 'None'; $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User; "
      + '$security = [System.Security.AccessControl.FileSecurity]::new(); $security.SetOwner($sid); $security.SetAccessRuleProtection($true, $false); '
      + '$security.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($sid, [System.Security.AccessControl.FileSystemRights]::FullControl, [System.Security.AccessControl.AccessControlType]::Allow)); '
      + '[System.IO.File]::SetAccessControl($env:AGENT_BOARD_ACL_FIXTURE_PATH, $security)',
  ], { env: { ...process.env, AGENT_BOARD_ACL_FIXTURE_PATH: file }, windowsHide: true, stdio: 'pipe' })
}

const windowsAcl = (file, env) => {
  const system = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32')
  return JSON.parse(execFileSync(join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command',
    '$acl = Microsoft.PowerShell.Security\\Get-Acl -LiteralPath $env:AGENT_BOARD_ACL_TEST_PATH; '
      + '[pscustomobject]@{ AreAccessRulesProtected = $acl.AreAccessRulesProtected; Sddl = $acl.Sddl; OwnerSid = $acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value; CurrentSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value; Sids = @($acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]) | ForEach-Object { $_.IdentityReference.Value }) } | Microsoft.PowerShell.Utility\\ConvertTo-Json -Compress',
  ], {
    env: { ...env, PSModulePath: join(system, 'WindowsPowerShell', 'v1.0', 'Modules'), AGENT_BOARD_ACL_TEST_PATH: file }, encoding: 'utf8', windowsHide: true,
  }))
}

// A live session's question: a stopped session's question no longer waits on you (#185),
// so page tests that need a waiting question add this one.
const LIVE_QUESTION = `\n## billing\n<!-- auto session=d4e5f6a7 agent=grok state=waiting updated=RECENT -->\n### Pick invoice format\n- [x] Read\n- [?] PDF or HTML?\n<!-- /auto session=d4e5f6a7 -->\n`

const servedModel = response => {
  const payload = response.json()
  assert.equal(response.status, 200, JSON.stringify({ status: response.status, note: payload.note }))
  return payload.model
}

test('a served model failure reports its HTTP status and note before questions are read', () => {
  const model = { asks: [] }
  assert.equal(servedModel({ status: 200, json: () => ({ model }) }), model)
  for (const status of [409, 500]) {
    const response = { status, json: () => ({ note: 'Synthetic ledger unavailable' }) }
    assert.throws(() => servedModel(response).asks, error => {
      assert.match(error.message, new RegExp(String(status)))
      assert.match(error.message, /Synthetic ledger unavailable/)
      return true
    })
  }
})

const page = async (more = '', env = {}, serveArgs = [], now, source = BOARD_SCRIPT, setup, cwd) => {
  const dir = mkdtempSync(join(tmpdir(), 'board-serve-'))
  const work = join(dir, 'api-gateway')
  mkdirSync(work)
  const run = join(dir, 'run')
  mkdirSync(run, { mode: 0o700 })
  const path = join(dir, 'progress.md')
  const recent = new Date((now ?? Date.now()) - 10 * 60 * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z')
  writeFileSync(path, `# Progress

## api-gateway
<!-- auto session=b2c3d4e5 agent=grok state=ended updated=${recent} resume=${GROK_ID} dir=${encodeURIComponent(work)} -->
### Pick the cache
- [x] Measured both
- [?] Redis or Memcached?
<!-- /auto session=b2c3d4e5 -->

## Job search
### Fabrikam fellowship
- [x] Draft the statement
- [ ] Ask two referees

## docs-site
<!-- auto session=c3d4e5f6 agent=gemini state=done updated=${recent} -->
### Fix the broken links
- [x] Fix them
<!-- /auto session=c3d4e5f6 -->
${more.replaceAll('RECENT', recent)}`)
  const stand = join(dir, 'grok-stand-in.mjs')
  // Writes down how it was run, then answers after a second, so a second send meets the first.
  writeFileSync(stand, `import { writeFileSync } from 'node:fs'
writeFileSync(${JSON.stringify(join(dir, 'grok-ran.json'))}, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd() }))
setTimeout(() => process.stdout.write('Redis it is; wiring it up now.\\n'), 1000)
`)
  const script = join(dir, 'agent-board.mjs')
  writeFileSync(script, `globalThis.AGENT_BOARD = ${JSON.stringify({ path, lang: 'en' })}\n${now === undefined ? '' : `Date.now = () => ${now}\n`}${source}`)
  setup?.(dir, path)
  const child = spawn(process.execPath, [script, '--serve-child', ...serveArgs], {
    cwd,
    env: { ...process.env, CLAUDE_PROGRESS_FILE: '', HOME: dir, USERPROFILE: dir, TEMP: dir, TMP: dir, APPDATA: dir, LOCALAPPDATA: dir, NO_COLOR: '1', AGENT_BOARD_GROK: stand, AGENT_BOARD_CODEX: stand, AGENT_BOARD_TEST_PID: String(process.pid), XDG_RUNTIME_DIR: run, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stderr = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', chunk => { stderr += chunk })
  const exited = new Promise(done => child.once('exit', code => done(code)))
  const url = await new Promise((done, fail) => {
    let out = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', chunk => {
      out += chunk
      if (out.includes('\n')) done(new URL(out.split('\n')[0].trim()))
    })
    exited.then(code => fail(new Error(`the server exited with ${code}: ${stderr}`)))
  })
  const port = Number(url.port)
  const token = url.searchParams.get('t')
  const call = (method, target, { body, headers = {} } = {}) =>
    new Promise((done, fail) => {
      const sent = { host: `127.0.0.1:${port}`, 'x-board-token': token, ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers }
      // A connection of its own for each call: a test that blocks on spawnSync past the server's
      // 5 s keep-alive would otherwise reuse a socket the server already closed (ECONNRESET).
      const req = request({ host: '127.0.0.1', port, method, path: target, headers: sent, agent: false }, res => {
        let data = ''
        res.setEncoding('utf8')
        res.on('data', chunk => (data += chunk))
        res.on('end', () => done({ status: res.statusCode, headers: res.headers, body: data, json: () => JSON.parse(data) }))
      })
      req.setTimeout(5000, () => req.destroy(new Error('Fixture HTTP request timed out')))
      req.on('error', fail)
      req.end(body === undefined ? undefined : JSON.stringify(body))
    })
  const rows = async () => {
    const model = servedModel(await call('GET', '/api/board'))
    return [...model.groups.flatMap(group => group.rows), ...model.stopped]
  }
  const rowOf = async title => (await rows()).find(row => row.title === title)
  const keyOf = async title => (await rowOf(title))?.key
  const close = async () => {
    if (child.exitCode === null) await call('POST', '/api/close', { body: {} }).catch(() => undefined)
    const code = await Promise.race([exited, new Promise(done => setTimeout(() => done('still running'), 5000))])
    if (code === 'still running') {
      child.kill()
      if (await Promise.race([exited, new Promise(done => setTimeout(() => done('still running'), 5000))]) === 'still running') throw new Error('Fixture process did not exit')
    }
    // The synchronous API does not retry a Windows process's lingering cwd handle.
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    return code
  }
  return { dir, path, url, port, token, call, rows, rowOf, keyOf, close, exited, stderr: () => stderr, served: servedAt(run, path) }
}

test('the page archives an ended same-prefix peer and leaves the other session on the board', { timeout: 30_000 }, async () => {
  const ended = (resume, title, step) => `<!-- auto session=a1b2c3d4 agent=codex state=ended updated=${ago(60000)} resume=${resume} -->\n### ${title}\n${step}\n<!-- /auto session=a1b2c3d4 -->\n`
  for (const [peerStep, label] of [['- [?] Beta question?', 'asking'], ['- [ ] Beta step', 'quiet']]) {
    const board = await page()
    try {
      writeFileSync(board.path, `# Progress\n\n## Synthetic\n${ended('a1b2c3d4-person-a', 'Alpha work', '- [?] Alpha question?')}\n${ended('a1b2c3d4-person-b', 'Beta work', peerStep)}`)
      const model = (await board.call('GET', '/api/board')).json().model
      const rows = [...model.groups.flatMap(group => group.rows), ...model.stopped]
      const row = rows.find(one => one.title === 'Beta work')
      assert.ok(row !== undefined && row.canArchive === true, `${label}: ${JSON.stringify(rows.map(one => [one.title, one.canArchive]))}`)
      const reply = await board.call('POST', '/api/act', { body: { key: row.key, type: 'archive', text: '', session: '', fp: row.fp } })
      assert.equal(reply.status, 200, `${label}: ${reply.body}`)
      const left = readFileSync(board.path, 'utf8')
      assert.ok(left.includes('Alpha work') && left.includes('Alpha question?') && !left.includes('Beta work'), `${label}: ${left}`)
    } finally { await board.close() }
  }
})

test('the page keeps a source copy for the archived same-title peer alone', { timeout: 30_000 }, async () => {
  const block = (state, updated, resume, step) => `<!-- auto session=a1b2c3d4 agent=codex state=${state} updated=${updated} resume=${resume} -->\n### Same work\n${step}\n<!-- /auto session=a1b2c3d4 -->\n`
  const board = await page()
  try {
    writeFileSync(board.path, `# Progress\n\n## Synthetic\n${block('waiting', ago(1000), 'a1b2c3d4-person-a', '- [?] Alpha question?')}\n${block('ended', ago(60000), 'a1b2c3d4-person-b', '- [?] Beta question?')}`)
    const model = (await board.call('GET', '/api/board')).json().model
    const row = [...model.groups.flatMap(group => group.rows), ...model.stopped].find(one => one.canArchive === true)
    assert.ok(row !== undefined, JSON.stringify(model))
    const reply = await board.call('POST', '/api/act', { body: { key: row.key, type: 'archive', text: '', session: '', fp: row.fp } })
    assert.equal(reply.status, 200, reply.body)
    const left = readFileSync(board.path, 'utf8')
    assert.ok(left.includes('Alpha question?') && !left.includes('Beta question?'), left)
    const archived = readdirSync(board.dir).filter(name => name.includes('-questions-source-')).map(name => JSON.parse(readFileSync(join(board.dir, name), 'utf8'))).filter(one => one.disposition === 'archived')
    assert.deepEqual(archived.map(one => one.record.words), ['Beta question?'])
  } finally { await board.close() }
})

// #921: the first view of a big board queues its question captures instead of
// writing all 500 inside the request, and the server answers a mailbox poll
// while they drain. Holding the continuation after its first batch shows
// that a poll can answer before the flush finishes, even if CI pauses (#1323).
// A poll issued while the first view itself still computes is printed, not asserted:
// the view computation alone is ~120-180 ms on this VM (T0), so that number
// is machine-dependent and not something the queue changes.
test('the first view of the synthetic big board queues its captures and the server answers a mailbox poll while they drain', { timeout: 60_000 }, async () => {
  const board = await page('', {}, [], undefined, `
import { existsSync as isCaptureFlushHeld, readdirSync as captureFlushFiles } from 'node:fs'
import { dirname as captureFlushDirectory } from 'node:path'
const captureImmediate = globalThis.setImmediate
globalThis.setImmediate = (callback, ...args) => captureImmediate(() => {
  const path = globalThis.AGENT_BOARD.path
  const isHeld = () => isCaptureFlushHeld(path + '.hold-captures')
  const count = captureFlushFiles(captureFlushDirectory(path)).filter(name => name.includes('-questions-source-')).length
  if (!isHeld() || count === 0) return callback(...args)
  const timer = setInterval(() => {
    if (isHeld()) return
    clearInterval(timer)
    callback(...args)
  }, 10)
})
${BOARD_SCRIPT}`, (_dir, path) => writeFileSync(path + '.hold-captures', ''))
  try {
    writeFileSync(board.path, bigBoard(460))
    const registered = (await board.call('POST', '/api/messages/register', { body: { agent: 'codex', session: 'a1b2c3d4', surface: '921 T1', turn: 'turn1' } })).json()
    const poll = async () => {
      const start = performance.now()
      const reply = await board.call('POST', '/api/messages/poll', { body: { connection: registered.id, secret: registered.secret, turn: 'turn1', receive: true } })
      return { status: reply.status, ms: performance.now() - start, messages: reply.json().messages }
    }
    const captures = () => readdirSync(board.dir).filter(name => name.includes('-questions-source-')).length
    const firstStart = performance.now()
    const first = board.call('GET', '/api/board')
    await delay(30)
    const during = await poll()
    const firstReply = await first
    const firstMs = performance.now() - firstStart
    assert.equal(firstReply.status, 200, firstReply.body)
    assert.equal(during.status, 200, JSON.stringify(during))
    assert.ok(Array.isArray(during.messages), JSON.stringify(during))
    // The view returned without writing all 500 captures synchronously: the
    // flush is still draining them in the background.
    const queued = captures()
    assert.ok(queued < 500, `the first view must queue the captures instead of writing them all, got ${queued} on disk at once`)
    const drainPoll = await poll()
    assert.equal(drainPoll.status, 200, JSON.stringify(drainPoll))
    const heldCaptures = captures()
    assert.ok(heldCaptures > 0 && heldCaptures < 500, `the poll must answer after the flush starts and before it finishes, got ${heldCaptures} captures`)
    rmSync(board.path + '.hold-captures')
    for (let tries = 0; tries < 1200; tries++) {
      if (captures() >= 500) break
      await delay(25)
    }
    assert.equal(captures(), 500, 'the flush must land every queued capture')
    console.log(`first view of the big board: ${firstMs.toFixed(1)} ms; poll during the first view: ${during.ms.toFixed(1)} ms (printed, not asserted — the view computation alone is ~120-180 ms here); poll while the flush drains: ${drainPoll.ms.toFixed(1)} ms`)
  } finally {
    rmSync(board.path + '.hold-captures', { force: true })
    await board.close()
  }
})

test('the first view of the synthetic big board shows the same model as the view after its captures drain, and every capture lands as a valid content-addressed file', { timeout: 60_000 }, async () => {
  // Dynamic import: questions.ts uses extensionless imports, which resolve
  // only through a registerHooks resolve hook (as tests/messaging.test.mjs
  // does); the hook is process-wide, so registering it here covers the import.
  registerHooks({ resolve(specifier, context, next) {
    try { return next(specifier, context) } catch (error) {
      if (error.code !== 'ERR_MODULE_NOT_FOUND' || !specifier.startsWith('.')) throw error
      return next(`${specifier}.ts`, context)
    }
  } })
  const { parseCapture } = await import('../hooks/questions.ts')
  const board = await page()
  try {
    writeFileSync(board.path, bigBoard(460))
    const first = (await board.call('GET', '/api/board')).json()
    assert.equal(first.model !== undefined, true)
    for (let tries = 0; tries < 1200; tries++) {
      if (readdirSync(board.dir).filter(name => name.includes('-questions-source-')).length >= 500) break
      await delay(25)
    }
    const second = (await board.call('GET', '/api/board')).json()
    // Only the request timestamps differ: the two views are seconds apart, and
    // this fixture's relative times are days old, so no minute boundary bites.
    delete first.now
    delete second.now
    delete first.model.view.now
    delete second.model.view.now
    assert.deepEqual(second, first)
    const names = readdirSync(board.dir).filter(name => name.includes('-questions-source-') && name.endsWith('.json'))
    assert.equal(names.length, 500, 'the flush must land one capture per new question')
    for (const name of names) {
      const text = readFileSync(join(board.dir, name), 'utf8')
      const hash = name.match(/([a-f0-9]{64})\.json$/)?.[1]
      assert.ok(hash !== undefined, name)
      assert.equal(createHash('sha256').update(text).digest('hex'), hash, name)
      assert.ok(parseCapture(text, hash) !== null, name)
    }
  } finally { await board.close() }
})

test('archiving a block while its captures are still pending writes the archived copies first and takes the block', { timeout: 60_000 }, async () => {
  // Dynamic import: questions.ts uses extensionless imports, which resolve
  // only through a registerHooks resolve hook (as tests/messaging.test.mjs
  // does); the hook is process-wide, so registering it here covers the import.
  registerHooks({ resolve(specifier, context, next) {
    try { return next(specifier, context) } catch (error) {
      if (error.code !== 'ERR_MODULE_NOT_FOUND' || !specifier.startsWith('.')) throw error
      return next(`${specifier}.ts`, context)
    }
  } })
  const { parseCapture } = await import('../hooks/questions.ts')
  const board = await page('', {}, [], undefined, `
import { existsSync as isCaptureFlushHeld, readdirSync as captureFlushFiles } from 'node:fs'
import { dirname as captureFlushDirectory } from 'node:path'
const captureImmediate = globalThis.setImmediate
globalThis.setImmediate = (callback, ...args) => captureImmediate(() => {
  const path = globalThis.AGENT_BOARD.path
  const isHeld = () => isCaptureFlushHeld(path + '.hold-captures')
  const count = captureFlushFiles(captureFlushDirectory(path)).filter(name => name.includes('-questions-source-') && name.endsWith('.json')).length
  if (!isHeld() || count < 390) return callback(...args)
  const timer = setInterval(() => {
    if (isHeld()) return
    clearInterval(timer)
    callback(...args)
  }, 10)
})
${BOARD_SCRIPT}`, (_dir, path) => writeFileSync(path + '.hold-captures', ''))
  try {
    const source = bigBoard(460)
    writeFileSync(board.path, source)
    const model = (await board.call('GET', '/api/board')).json().model
    const row = [...model.stopped, ...model.groups.flatMap(group => group.rows)].filter(one => one.canArchive === true).at(-1)
    assert.ok(row !== undefined, 'the big board must have an archivable row')
    for (let tries = 0; tries < 1200; tries++) {
      if (readdirSync(board.dir).filter(name => name.includes('-questions-source-') && name.endsWith('.json')).length >= 390) break
      await delay(25)
    }
    const beforeAct = readdirSync(board.dir).filter(name => name.includes('-questions-source-') && name.endsWith('.json')).length
    assert.ok(beforeAct >= 390 && beforeAct < 400, `the background flush must pause with the last stopped block's captures still pending, got ${beforeAct}`)
    // The first view queued the captures; the archive press must drain them
    // synchronously before taking the block (R3), so all 500 are on disk the
    // moment the press returns even while the background continuation is held.
    const reply = await board.call('POST', '/api/act', { body: { key: row.key, type: 'archive', text: '', session: '', fp: row.fp } })
    assert.equal(reply.status, 200, reply.body)
    const names = readdirSync(board.dir).filter(name => name.includes('-questions-source-') && name.endsWith('.json'))
    const parsed = names.map(name => JSON.parse(readFileSync(join(board.dir, name), 'utf8')))
    const archived = parsed.filter(one => one.disposition === 'archived')
    // The press drained the 500 pending captures first (R3); the archived
    // copies are extra files, one per question of the archived block.
    assert.equal(parsed.filter(one => one.disposition !== 'archived').length, 500, 'the archive must drain the pending captures first')
    assert.equal(names.length, 500 + archived.length)
    const left = readFileSync(board.path, 'utf8')
    assert.ok(!left.includes(row.title), `the archived block must be gone: ${row.title}`)
    const lines = source.split('\n')
    const at = lines.findIndex(line => line === `### ${row.title}`)
    const expected = []
    if (at !== -1) for (let i = at + 1; i < lines.length && !lines[i].startsWith('<!-- /auto'); i++) {
      const match = lines[i].match(/^- \[\?\] (.*)$/)
      if (match !== null) expected.push(match[1])
    }
    assert.ok(expected.length > 0, `the archived row must ask a question: ${row.title}`)
    assert.deepEqual(archived.map(one => one.record.words).sort(), [...expected].sort(), 'the archive must write an archived copy of each of the block\u2019s questions')
    for (const name of names) {
      const text = readFileSync(join(board.dir, name), 'utf8')
      const hash = name.match(/([a-f0-9]{64})\.json$/)?.[1]
      assert.ok(hash !== undefined && parseCapture(text, hash) !== null, name)
    }
  } finally {
    rmSync(board.path + '.hold-captures', { force: true })
    await board.close()
  }
})

// #921 T6: killing the page mid-flush and restarting it re-queues the missing
// captures from the ledger (the records persist in the ledger file).
// Linux-only: kill/restart timing is racy on Windows file locks.
test('killing the page mid-flush and restarting it re-queues the missing captures from the ledger', { timeout: 60_000, skip: process.platform !== 'linux' && 'kill/restart timing is racy on Windows file locks (#921 T6)' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'board-921-t6-'))
  const path = join(dir, 'progress.md')
  writeFileSync(path, bigBoard(460))
  const script = join(dir, 'agent-board.mjs')
  writeFileSync(script, `globalThis.AGENT_BOARD = ${JSON.stringify({ path, lang: 'en' })}\n${BOARD_SCRIPT}`)
  const captures = () => readdirSync(dir).filter(name => name.includes('-questions-source-')).length
  const serve = async runDir => {
    const child = spawn(process.execPath, [script, '--serve-child'], {
      cwd: dir,
      env: { ...process.env, CLAUDE_PROGRESS_FILE: '', HOME: dir, USERPROFILE: dir, TEMP: dir, TMP: dir, APPDATA: dir, LOCALAPPDATA: dir, NO_COLOR: '1', AGENT_BOARD_TEST_PID: String(process.pid), XDG_RUNTIME_DIR: runDir },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stderr = ''
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', chunk => { stderr += chunk })
    const exited = new Promise(done => child.once('exit', code => done(code)))
    const url = await new Promise((done, fail) => {
      let out = ''
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', chunk => {
        out += chunk
        if (out.includes('\n')) done(new URL(out.split('\n')[0].trim()))
      })
      exited.then(code => fail(new Error(`the server exited with ${code}: ${stderr}`)))
    })
    const port = Number(url.port)
    const token = url.searchParams.get('t')
    const call = (method, target, body) => new Promise((done, fail) => {
      const req = request({ host: '127.0.0.1', port, method, path: target, headers: { host: `127.0.0.1:${port}`, 'x-board-token': token, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, agent: false }, res => {
        let data = ''
        res.setEncoding('utf8')
        res.on('data', chunk => { data += chunk })
        res.on('end', () => done({ status: res.statusCode, body: data, json: () => JSON.parse(data) }))
      })
      req.setTimeout(10_000, () => req.destroy(new Error('T6 HTTP request timed out')))
      req.on('error', fail)
      req.end(body === undefined ? undefined : JSON.stringify(body))
    })
    return { child, exited, call, stderr: () => stderr }
  }
  try {
    const run1 = join(dir, 'run1')
    mkdirSync(run1, { mode: 0o700 })
    const first = await serve(run1)
    try {
      const reply = await first.call('GET', '/api/board')
      assert.equal(reply.status, 200, reply.body)
      // Kill it mid-flush: the drain needs ~100 ticks, so only a few captures
      // have landed this soon after the first view.
      first.child.kill()
      await first.exited
      const atKill = captures()
      assert.ok(atKill < 500, `the kill must catch the flush mid-drain, got ${atKill} captures`)
    } finally {
      if (first.child.exitCode === null) first.child.kill()
    }
    // A fresh runtime folder, so the killed page's address file does not stop
    // the restart; the ledger and the partial captures are in the same dir.
    const run2 = join(dir, 'run2')
    mkdirSync(run2, { mode: 0o700 })
    const second = await serve(run2)
    try {
      const reply = await second.call('GET', '/api/board')
      assert.equal(reply.status, 200, reply.body)
      for (let tries = 0; tries < 1200; tries++) {
        if (captures() >= 500) break
        await delay(25)
      }
      assert.equal(captures(), 500, 'the restart must re-derive the missing captures from the ledger')
    } finally {
      await second.call('POST', '/api/close', {}).catch(() => undefined)
      await Promise.race([second.exited, delay(5000)])
      if (second.child.exitCode === null) second.child.kill()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

// #921: a resolved capture is written synchronously inside the resolving view,
// not queued for the background flush. After a restart copiesToKeep emits
// nothing for a record the ledger already holds resolved, so a queued resolved
// copy lost to an exit is never re-derived. The view here runs in-process, so
// the assertions run in the same tick as the view: no flush tick can have run
// yet, and a resolved file on disk can only be the synchronous write.
test('a view that resolves a question writes its resolved capture synchronously, before the flush runs', { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'board-921-resolved-'))
  const path = join(dir, 'progress.md')
  const source = `# Progress\n\n## Synthetic\n<!-- auto session=a1b2c3d4 agent=codex state=waiting updated=${ago(60000)} resume=a1b2c3d4 -->\n### Answer this\n- [?] Ship it, OK?\n<!-- /auto session=a1b2c3d4 -->\n`
  writeFileSync(path, source)
  const script = join(dir, 'worker.mjs')
  const skipped = replaceEntryCall(BOARD_SCRIPT)
  assert.notEqual(skipped, BOARD_SCRIPT, 'the generated entry point must be disabled before import')
  writeFileSync(script, `globalThis.AGENT_BOARD = ${JSON.stringify({ path, lang: 'en' })}\n${skipped}\nexport { view, path };\n`)
  const previousArgs = process.argv
  const previousBoard = globalThis.AGENT_BOARD
  const previousProgress = process.env.CLAUDE_PROGRESS_FILE
  let runtime
  try {
    process.argv = [process.execPath, script, '--keys', 'q']
    delete process.env.CLAUDE_PROGRESS_FILE
    runtime = await import(pathToFileURL(script).href)
  } finally {
    globalThis.AGENT_BOARD = previousBoard; process.argv = previousArgs
    if (previousProgress === undefined) delete process.env.CLAUDE_PROGRESS_FILE
    else process.env.CLAUDE_PROGRESS_FILE = previousProgress
  }
  try {
    const captures = () => readdirSync(dir).filter(name => name.includes('-questions-source-')).map(name => JSON.parse(readFileSync(join(dir, name), 'utf8')))
    // The first view opens the question, so its unresolved capture is queued,
    // not written — and no flush tick has run yet, so nothing is on disk.
    runtime.view()
    assert.equal(captures().length, 0, 'no capture may land before the flush runs')
    // Tick the question done: the next view observes the open-to-resolved
    // transition, and the resolved capture must be on disk the moment that
    // view returns, with no drain wait.
    writeFileSync(path, source.replace('- [?] Ship it, OK?', '- [x] Ship it, OK?'))
    runtime.view()
    const landed = captures()
    const resolved = landed.filter(one => one.disposition === 'resolved')
    assert.equal(resolved.length, 1, `the resolving view must write the resolved capture synchronously, got ${JSON.stringify(landed.map(one => one.disposition))}`)
    assert.equal(resolved[0].record.isUnresolved, false)
    // The control: the unresolved capture is still queued, not on disk — no
    // flush tick ran, so the resolved file above is the synchronous write.
    assert.equal(landed.filter(one => one.disposition === 'unresolved').length, 0, 'the flush must not have run yet')
    // The same pass retires the record (its block no longer waits on it), so
    // the ledger keeps it unresolved with a retirement proof — and a restart
    // emits no resolved copy for it. The file above is the only receipt.
    const ledger = JSON.parse(readFileSync(join(dir, 'progress-questions.json'), 'utf8'))
    const record = ledger.records.find(one => one.id === resolved[0].record.id)
    assert.equal(record?.isWaiting, false)
    assert.equal(record?.isPresent, false)
    const retired = readdirSync(dir).filter(name => name.startsWith('progress-questions-retired-'))
    assert.equal(retired.length, 1, `the resolving view must retire the record, got ${JSON.stringify(retired)}`)
    assert.equal(JSON.parse(readFileSync(join(dir, retired[0]), 'utf8')).hash, createHash('sha256').update(resolved[0].record.id).digest('hex'))
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

// #921 dot P1/P2: an in-process board worker whose flush helpers are exposed,
// so a test can call flushQuestionCaptures directly and read the queue. The
// bundle text is the generated board script; the entry point is disabled and
// the helpers are exported, as the resolved-capture test does for view/path.
const flushWorker = async (source) => {
  const dir = mkdtempSync(join(tmpdir(), 'board-921-dot-'))
  const path = join(dir, 'progress.md')
  writeFileSync(path, source)
  const script = join(dir, 'worker.mjs')
  const skipped = replaceEntryCall(BOARD_SCRIPT)
  assert.notEqual(skipped, BOARD_SCRIPT, 'the generated entry point must be disabled before import')
  writeFileSync(script, `globalThis.AGENT_BOARD = ${JSON.stringify({ path, lang: 'en' })}\n${skipped}\nexport { view, path, flushQuestionCaptures, pendingQuestionCaptures };\n`)
  const previousArgs = process.argv
  const previousBoard = globalThis.AGENT_BOARD
  const previousProgress = process.env.CLAUDE_PROGRESS_FILE
  let runtime
  try {
    process.argv = [process.execPath, script, '--keys', 'q']
    delete process.env.CLAUDE_PROGRESS_FILE
    runtime = await import(pathToFileURL(script).href)
  } finally {
    globalThis.AGENT_BOARD = previousBoard; process.argv = previousArgs
    if (previousProgress === undefined) delete process.env.CLAUDE_PROGRESS_FILE
    else process.env.CLAUDE_PROGRESS_FILE = previousProgress
  }
  return { runtime, dir, path }
}

// Runs fn synchronously and returns how many flush-failure lines it wrote to
// stderr — one per capture the flush attempted and could not write.
const countFlushFailures = (fn) => {
  let lines = 0
  const real = process.stderr.write.bind(process.stderr)
  process.stderr.write = (chunk, ...rest) => {
    if (String(chunk).includes('could not write queued question capture')) lines += 1
    return real(chunk, ...rest)
  }
  try { fn() } finally { process.stderr.write = real }
  return lines
}

// #921 dot P1: a flush write failure must not drop a capture whose record is
// no longer in the ledger. A stale replay empties the ledger while the
// captures are still pending, so the queued copies are the only remaining
// evidence; dropping them on a transient failure loses the question for good.
// The view here runs in-process, so the flush is called directly and no
// scheduled tick can run in between.
test('a failed flush keeps the pending captures, so a question survives a stale-ledger replay and a transient write failure', { timeout: 60_000 }, async () => {
  const { runtime, dir, path } = await flushWorker(bigBoard(460))
  try {
    const ledgerPath = join(dir, 'progress-questions.json')
    const landed = () => readdirSync(dir).filter(name => name.includes('-questions-source-') && name.endsWith('.json') && statSync(join(dir, name)).isFile()).length
    const captureFile = key => join(dir, `progress-questions-source-${createHash('sha256').update(key).digest('hex')}.json`)
    // The first view queues 500 captures; one flush tick lands 5.
    runtime.view()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(landed(), 5, 'one flush tick must land 5 captures')
    assert.equal(runtime.pendingQuestionCaptures.size, 495, 'the rest must still be queued')
    const targetKey = [...runtime.pendingQuestionCaptures.keys()][0]
    const target = runtime.pendingQuestionCaptures.get(targetKey)
    // Replay a stale empty ledger and remove the reporter blocks: the
    // persisted ledger now holds only the 5 landed captures, but the view
    // still shows the target from the pending queue.
    writeFileSync(ledgerPath, '{"version":1,"next":1,"records":[],"legacy":{}}\n')
    writeFileSync(path, '# Synthetic big board\n')
    const second = runtime.view()
    assert.equal(JSON.stringify(second).includes(target.record.words), true, 'the target must still be displayed from the pending captures')
    assert.equal(JSON.parse(readFileSync(ledgerPath, 'utf8')).records.length, 5, 'only the 5 landed captures may be persisted')
    // Block every pending capture path, then one direct flush call: every
    // write fails.
    const blocked = []
    for (const key of [...runtime.pendingQuestionCaptures.keys()]) { const file = captureFile(key); mkdirSync(file); blocked.push(file) }
    const failures = countFlushFailures(() => runtime.flushQuestionCaptures(5))
    assert.equal(failures, 5, `one flush call must attempt only its budget, got ${failures} attempts`)
    assert.equal(runtime.pendingQuestionCaptures.size, 495, 'the failed entries must stay queued')
    // Restore writes and view again: the target must still be displayed, and
    // the retry must land its capture.
    for (const file of blocked) rmdirSync(file)
    const third = runtime.view()
    assert.equal(JSON.stringify(third).includes(target.record.words), true, 'the target must survive the failed flush')
    for (let tries = 0; tries < 1200; tries++) {
      if (landed() >= 500) break
      await delay(25)
    }
    assert.equal(landed(), 500, 'the retry must land every queued capture')
    assert.equal(readFileSync(captureFile(targetKey), 'utf8').includes(target.record.words), true, 'the target capture must land')
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

// #921 dot P2: a flush that cannot write must count its failed attempts
// toward the per-tick budget. Counting only successes let one tick attempt
// the whole queue when every write failed, defeating the bounded background
// work the first view depends on.
test('a flush that cannot write counts its failed attempts toward the per-tick budget', { timeout: 30_000 }, async () => {
  const source = `# Progress\n\n## Synthetic\n<!-- auto session=a1b2c3d4 agent=codex state=waiting updated=${ago(60000)} resume=a1b2c3d4 -->\n### Ten questions\n${Array.from({ length: 10 }, (_, i) => `- [?] Question ${i + 1}, OK?`).join('\n')}\n<!-- /auto session=a1b2c3d4 -->\n`
  const { runtime, dir } = await flushWorker(source)
  try {
    const landed = () => readdirSync(dir).filter(name => name.includes('-questions-source-') && name.endsWith('.json') && statSync(join(dir, name)).isFile()).length
    const captureFile = key => join(dir, `progress-questions-source-${createHash('sha256').update(key).digest('hex')}.json`)
    runtime.view()
    assert.equal(runtime.pendingQuestionCaptures.size, 10, 'the first view must queue one capture per question')
    assert.equal(landed(), 0, 'no capture may land before the flush runs')
    const blocked = []
    for (const key of [...runtime.pendingQuestionCaptures.keys()]) { const file = captureFile(key); mkdirSync(file); blocked.push(file) }
    const failures = countFlushFailures(() => runtime.flushQuestionCaptures(5))
    assert.equal(failures, 5, `one flush call must attempt only its budget, got ${failures} attempts`)
    assert.equal(runtime.pendingQuestionCaptures.size, 10, 'the failed entries must stay queued')
    for (const file of blocked) rmdirSync(file)
    for (let tries = 0; tries < 1200; tries++) {
      if (landed() >= 10) break
      await delay(25)
    }
    assert.equal(landed(), 10, 'the retry must land every queued capture')
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('live blocks of every agent refuse forged web archives without writes and terminal a and tidy preserve them', { timeout: 30_000 }, async () => {
  const agents = ['claude', 'codex', 'gemini', 'cursor', 'grok', 'muse', 'hermes', 'openclaw', 'opencode', 'antigravity', 'deepseek', 'custom-agent']
  const blocks = agents.flatMap((agent, index) => ['working', 'waiting'].map((state, n) => {
    const id = String(10000000 + index * 2 + n)
    return `<!-- auto session=${id} agent=${agent} state=${state} updated=${ago(60000)} -->\n### Synthetic ${agent} ${state}\n- [ ] Next step\n<!-- /auto session=${id} -->\n`
  })).join('\n')
  const board = await page()
  try {
    const file = `# Progress\n\n## Synthetic\n${blocks}`
    writeFileSync(board.path, file)
    const files = readdirSync(board.dir).sort()
    const model = (await board.call('GET', '/api/board')).json().model
    const rows = [...model.groups.flatMap(group => group.rows), ...model.stopped]
    assert.equal(rows.length, 24)
    const html = (await board.call('GET', `/?t=${board.token}`)).body
    const dom = await pageDom(html, model, { post: async request => {
      const response = await board.call('POST', request.path, { body: request.body })
      return { ok: response.status < 300, json: async () => response.json() }
    } })
    // A running task keeps its Archive button and says why it cannot be archived only once it is pressed.
    assert.ok(!dom.node('board').textContent.includes('Still running'), dom.node('board').textContent)
    const archives = dom.buttons().filter(button => button.textContent === 'Archive')
    assert.equal(archives.length, 24)
    archives[0].click()
    await dom.settle()
    assert.ok(dom.node('board').textContent.includes('Still running; archive after it stops.'))
    assert.equal(readFileSync(board.path, 'utf8'), file)
    for (const row of rows) {
      assert.equal(row.canArchive, false)
      const reply = await board.call('POST', '/api/act', { body: { key: row.key, type: 'archive', text: '', session: '', fp: row.fp } })
      assert.equal(reply.status, 409, reply.body)
      assert.match(reply.json().note, /Still running/)
      assert.equal(readFileSync(board.path, 'utf8'), file)
      assert.deepEqual(readdirSync(board.dir).sort(), files)
    }
    const terminal = execFileSync(process.execPath, [join(board.dir, 'agent-board.mjs'), '--keys', `${Array.from({ length: 24 }, () => 'a down').join(' ')} a`], { env: { ...process.env, CLAUDE_PROGRESS_FILE: '', NO_COLOR: '1' }, encoding: 'utf8', timeout: 5000 })
    assert.match(terminal, /Still running; archive after it stops\./)
    assert.equal(readFileSync(board.path, 'utf8'), file)
    assert.deepEqual(readdirSync(board.dir).sort(), files)
    assert.equal((await board.call('POST', '/api/tidy', { body: {} })).status, 200)
    assert.equal(readFileSync(board.path, 'utf8'), file)
    assert.deepEqual(readdirSync(board.dir).sort(), files)
  } finally { await board.close() }
})

test('page Confirm done buttons act once with exact fingerprints and journal all new ticks in three languages', { timeout: 30_000 }, async () => {
  const labels = { en: 'Confirm done', 'zh-TW': '確認完成', 'zh-CN': '确认完成' }
  for (const lang of Object.keys(labels)) {
    const board = await page('', {}, ['--lang', lang])
    try {
      const steps = '- [ ] Todo\n- [~] Doing\n- [?] Ask?\n- [>] Running\n- [!] Blocked\n- [-] Canceled\n- [x] Already done\n'
      const file = `## Synthetic\n### Manual\n${steps}\n<!-- auto session=11223344 agent=claude state=ended updated=${ago(3600000)} -->\n### Ended Claude\n${steps}<!-- /auto session=11223344 -->\n<!-- auto session=22334455 agent=codex state=waiting updated=${ago(13 * 3600000)} -->\n### Stopped Codex\n${steps}<!-- /auto session=22334455 -->\n<!-- auto session=33445566 agent=codex state=working updated=${ago(60000)} -->\n### Live task\n- [ ] Leave open\n<!-- /auto session=33445566 -->\n`
      writeFileSync(board.path, file)
      const model = (await board.call('GET', '/api/board')).json().model
      const rows = [...model.stopped, ...model.groups.flatMap(group => group.rows)]
      assert.equal(rows.filter(row => row.canConfirm).length, 3)
      const html = (await board.call('GET', `/?t=${board.token}`)).body
      const dom = await pageDom(html, model, { post: async request => {
        const response = await board.call('POST', request.path, { body: request.body })
        assert.equal(response.status, 200, response.body)
        return { ok: true, json: async () => response.json() }
      } })
      const buttons = node => node.childNodes.flatMap(child => [...(child.tag === 'button' ? [child] : []), ...buttons(child)])
      const confirms = buttons(dom.node('board')).filter(button => button.textContent === labels[lang])
      // The hand-kept Manual task has an open question, so it sits on the Needs you sheet and offers Done there:
      // Confirm done is offered by the two stopped tasks' rows.
      assert.equal(confirms.length, 2)
      // Each button sits in its task's row: press the ended Claude task's.
      const titleOf = button => {
        for (let node = button; node; node = node.parentNode) if (node.tag === 'li' && node.getAttribute('data-k') !== null) return pressWalk(node).find(one => one.className === 'r-title')?.textContent
        return undefined
      }
      confirms.find(button => titleOf(button) === 'Ended Claude').click()
      await dom.settle()
      const live = rows.find(row => row.title === 'Live task')
      assert.equal((await board.call('POST', '/api/act', { body: { key: live.key, type: 'done', fp: live.fp } })).status, 409)
      for (const row of rows.filter(row => row.canConfirm && row.title !== 'Ended Claude')) {
        const response = await board.call('POST', '/api/act', { body: { key: row.key, type: 'done', fp: row.fp } })
        assert.equal(response.status, 200, response.body)
      }
      const after = readFileSync(board.path, 'utf8')
      assert.equal((after.match(/state=done updated=/g) ?? []).length, 2)
      assert.equal((after.match(/- \[-\] Canceled/g) ?? []).length, 3)
      assert.ok(after.includes('- [ ] Leave open'))
      const journal = readdirSync(board.dir).find(name => name.includes('-journal-'))
      const history = readFileSync(join(board.dir, journal), 'utf8')
      assert.equal(history.split('\n').filter(line => line.startsWith('- ')).length, 15)
      assert.ok(!history.includes('Canceled') && !history.includes('Already done'))
      const repeat = await board.call('POST', '/api/act', { body: { key: rows.find(row => row.title === 'Manual').key, type: 'done', fp: rows.find(row => row.title === 'Manual').fp } })
      assert.equal(repeat.status, 409)
      assert.equal(readFileSync(join(board.dir, journal), 'utf8'), history)
      writeFileSync(board.path, file)
      const changed = file.replace('Doing', 'Changed later step')
      writeFileSync(board.path, changed)
      const row = rows.find(row => row.title === 'Manual')
      assert.equal((await board.call('POST', '/api/act', { body: { key: row.key, type: 'done', fp: row.fp } })).status, 409)
      assert.equal(readFileSync(board.path, 'utf8'), changed)
    } finally { await board.close() }
  }
})

test('unseen inbox questions survive same-batch end and restart after a stale mutable ledger overwrite', { timeout: 30_000 }, async () => {
  const board = await page()
  try {
    const inbox = join(board.dir, 'progress-inbox')
    mkdirSync(inbox)
    const texts = ['Keep option A?', 'Keep option B?', 'Keep the end-only original?']
    const names = ['codex-turn-1792152000-1.json', 'codex-turn-1792152000-2.json', 'codex-end-1792152000-3.json']
    names.forEach((name, index) => writeFileSync(join(inbox, name), JSON.stringify({ session_id: 'one-owner', cwd: '/work/api-gateway', last_assistant_message: texts[index] })))
    const model = async () => (await board.call('GET', '/api/board')).json().model
    const asks = (await model()).asks.filter(one => one.agent === 'codex')
    assert.deepEqual(asks.map(one => one.text).sort(), [...texts].sort())
    const file = join(board.dir, 'progress-questions.json')
    const records = JSON.parse(readFileSync(file, 'utf8')).records.filter(one => texts.includes(one.words))
    assert.equal(records.length, 3)
    // #921 queues the captures instead of writing them inside the view: wait
    // for the background flush to land the capture for each question before
    // asserting on the files. A file seen mid-write parses as nothing yet.
    const hasCapture = text => {
      try {
        return readdirSync(board.dir).filter(name => /^progress-questions-source-[a-f0-9]{64}\.json$/.test(name)).some(name => JSON.parse(readFileSync(join(board.dir, name), 'utf8')).record.source.text === text)
      } catch {
        return false
      }
    }
    for (let tries = 0; tries < 400 && !texts.every(hasCapture); tries++) await delay(25)
    const captures = readdirSync(board.dir).filter(name => /^progress-questions-source-[a-f0-9]{64}\.json$/.test(name))
    for (const text of texts) assert.ok(captures.some(name => JSON.parse(readFileSync(join(board.dir, name), 'utf8')).record.source.text === text))
    for (const name of names) rmSync(join(inbox, name))
    writeFileSync(file, JSON.stringify({ version: 1, next: 1, records: [], legacy: {} }))
    assert.deepEqual((await model()).asks.filter(one => one.agent === 'codex').map(one => one.text).sort(), [...texts].sort())
    const restarted = execFileSync(process.execPath, [join(board.dir, 'agent-board.mjs'), '--chat'], { env: { ...process.env, CLAUDE_PROGRESS_FILE: board.path, NO_COLOR: '1' }, encoding: 'utf8' })
    for (const text of texts) assert.ok(restarted.includes(text), restarted)
    const recovered = JSON.parse(readFileSync(file, 'utf8')).records
    for (const record of records) assert.equal(recovered.find(one => one.id === record.id)?.firstObserved, record.firstObserved)
  } finally {
    await board.close()
  }
})

test('the terminal and served boards show only the newest thirty inbox files', { timeout: 30_000 }, async () => {
  const board = await page()
  try {
    const inbox = join(board.dir, 'progress-inbox')
    mkdirSync(inbox)
    const now = Date.now()
    for (let i = 0; i < 35; i++) {
      const file = join(inbox, `codex-turn-1792152000-${i}.json`)
      writeFileSync(file, JSON.stringify({ session_id: `demo-${i}`, cwd: '/work/api-gateway', last_assistant_message: `Use limit ${i}?` }))
      const at = new Date(now - i * 1000)
      utimesSync(file, at, at)
    }
    const terminal = execFileSync(process.execPath, [join(board.dir, 'agent-board.mjs'), '--print'], {
      env: { ...process.env, CLAUDE_PROGRESS_FILE: board.path, NO_COLOR: '1' },
      encoding: 'utf8',
    })
    const served = (await board.call('GET', '/api/board')).json().model.asks.filter(one => one.agent === 'codex')
    assert.equal(served.length, 30)
    for (let i = 0; i < 35; i++) {
      assert.equal(terminal.includes(`Use limit ${i}?`), i < 30, terminal)
      assert.equal(served.some(turn => turn.text === `Use limit ${i}?`), i < 30, JSON.stringify(served))
    }
  } finally {
    await board.close()
  }
})

test('marking a question answered on the page or with h on the board writes only the hidden list, sends nothing, and shows it again', { timeout: 30_000 }, async () => {
  const board = await page(`
## billing
<!-- auto session=d4e5f6a7 agent=codex state=waiting updated=RECENT -->
### Pick the invoice format
- [?] PDF or HTML?
<!-- /auto session=d4e5f6a7 -->
`)
  try {
    const { call, dir, path } = board
    const before = readFileSync(path, 'utf8')
    const hidden = () => JSON.parse(readFileSync(join(dir, 'progress-answered.json'), 'utf8')).answered
    const question = () => JSON.parse(readFileSync(join(dir, 'progress-questions.json'), 'utf8')).records.find(row => row.words === 'PDF or HTML?' && row.isWaiting).id
    const model = async () => (await call('GET', '/api/board')).json().model
    const ask = (await model()).asks.find(one => one.agent === 'codex')
    assert.equal(ask.canHide, true)
    assert.deepEqual(ask.answers, ['PDF', 'HTML'])
    const hid = await call('POST', '/api/act', { body: { key: ask.key, type: 'hide' } })
    assert.equal(hid.status, 200, hid.body)
    assert.equal(hid.json().note, 'Hidden: “PDF or HTML?”; it comes back when the question changes.')
    assert.deepEqual(hidden(), [question()])
    const after = await model()
    assert.equal(after.asks.some(one => one.agent === 'codex'), false)
    assert.deepEqual(after.hidden.map(one => one.text), ['PDF or HTML?'])
    // A quick answer pressed on the page drawn before the question was hidden is refused.
    const late = await call('POST', '/api/act', { body: { key: ask.key, type: 'send', text: 'PDF', session: 'd4e5f6a7' } })
    assert.equal(late.status, 409)
    assert.equal(late.json().note, 'That line just changed; check the one chosen now and press again.')
    const shown = await call('POST', '/api/act', { body: { key: after.hidden[0].key, type: 'unhide' } })
    assert.equal(shown.status, 200, shown.body)
    assert.deepEqual(hidden(), [])
    // The terminal board's h writes the same list, and u lists everything hidden again.
    const script = join(dir, 'agent-board.mjs')
    const play = keys => execFileSync(process.execPath, [script, '--keys', keys], { env: { ...process.env, CLAUDE_PROGRESS_FILE: '', NO_COLOR: '1' }, encoding: 'utf8' })
    const marked = play('h')
    assert.ok(marked.includes('Hidden: “PDF or HTML?”'), marked)
    assert.ok(marked.includes('1 answered, hidden · u show them again'), marked)
    assert.deepEqual(hidden(), [question()])
    assert.equal((await model()).hidden.length, 1)
    const again = play('u')
    assert.ok(again.includes('The hidden questions are shown again.'), again)
    assert.deepEqual(hidden(), [])
    // A list written just now that is not JSON may be another write caught half-way: the press
    // leaves it and says so. Left broken for a while, it is written anew by the next press.
    const list = join(dir, 'progress-answered.json')
    writeFileSync(list, '{"answered": ["x"')
    const kept = play('h')
    assert.ok(kept.includes("Couldn't save that it was answered"), kept)
    const refused = await call('POST', '/api/act', { body: { key: ask.key, type: 'hide' } })
    assert.deepEqual([refused.status, refused.json().note], [409, "Couldn't save that it was answered; it stays on the list."])
    assert.equal(readFileSync(list, 'utf8'), '{"answered": ["x"')
    const old = new Date(Date.now() - 60_000)
    utimesSync(list, old, old)
    play('h')
    assert.deepEqual(hidden(), [question()])
    // Nothing went to any agent, and every block is as its session wrote it.
    assert.equal(readFileSync(path, 'utf8'), before)
    assert.ok(!existsSync(join(dir, 'grok-ran.json')))
  } finally {
    await board.close()
  }
})

test('the serve page repairs a torn ledger and hides its captured question without changing the report', { timeout: 30_000 }, async () => {
  // A live session's question: a stopped session's question no longer waits on you (#185).
  const board = await page(`\n## billing\n<!-- auto session=d4e5f6a7 agent=codex state=waiting updated=RECENT -->\n### Pick invoice format\n- [x] Read\n- [?] PDF or HTML?\n<!-- /auto session=d4e5f6a7 -->\n`)
  try {
    const report = readFileSync(board.path, 'utf8')
    const model = async () => (await board.call('GET', '/api/board')).json().model
    const asks = (await model()).asks
    assert.equal(asks.length, 1)
    const before = asks[0]
    const ledger = join(board.dir, 'progress-questions.json')
    const identity = JSON.parse(readFileSync(ledger, 'utf8')).records.find(row => row.words === 'PDF or HTML?' && row.isWaiting).id
    writeFileSync(ledger, '{"version":1,')
    const restored = (await model()).asks.find(row => row.text === before.text)
    assert.ok(restored?.canHide)
    const hid = await board.call('POST', '/api/act', { body: { key: restored.key, type: 'hide' } })
    assert.equal(hid.status, 200, hid.body)
    assert.deepEqual(JSON.parse(readFileSync(join(board.dir, 'progress-answered.json'), 'utf8')).answered, [identity])
    assert.equal((await model()).asks.length, 0)
    assert.equal(readFileSync(board.path, 'utf8'), report)
    const saved = readdirSync(board.dir).filter(name => name.startsWith('progress-questions.json.torn-'))
    assert.equal(saved.length, 1)
    assert.equal(readFileSync(join(board.dir, saved[0]), 'utf8'), '{"version":1,')
  } finally {
    await board.close()
  }
})

test('served questions keep hidden identities across reordered reports and a fresh board process in every language', { timeout: 30_000 }, async () => {
  let board = await page(`\n## billing\n<!-- auto session=d4e5f6a7 agent=codex state=waiting updated=RECENT -->\n### Pick invoice format\n- [x] Read\n- [?] PDF or HTML?\n<!-- /auto session=d4e5f6a7 -->\n`)
  try {
    const model = async () => (await board.call('GET', '/api/board')).json().model
    const ask = (await model()).asks.find(one => one.agent === 'codex')
    assert.equal((await board.call('POST', '/api/act', { body: { key: ask.key, type: 'hide' } })).status, 200)
    const original = readFileSync(board.path, 'utf8')
    const changed = original.replace('- [x] Read\n- [?] PDF or HTML?', '- [?] PDF  or\tHTML?\n- [x] Inserted\n- [x] Read')
    writeFileSync(board.path, changed)
    const moved = await model()
    assert.equal(moved.asks.some(one => one.agent === 'codex'), false)
    assert.equal(moved.hidden.find(one => one.agent === 'codex')?.text, 'PDF  or\tHTML?')
    const saved = Object.fromEntries(['progress-answered.json', 'progress-questions.json'].map(name => [name, readFileSync(join(board.dir, name), 'utf8')]))
    await board.close()
    board = await page()
    writeFileSync(board.path, changed)
    for (const [name, text] of Object.entries(saved)) writeFileSync(join(board.dir, name), text)
    assert.equal((await model()).asks.some(one => one.agent === 'codex'), false)
    const script = join(board.dir, 'read-only-board.mjs')
    writeFileSync(script, `globalThis.AGENT_BOARD = ${JSON.stringify({ path: board.path, lang: 'en' })}\n${BOARD_SCRIPT.replace('openInBrowser(html,', '((target, done) => done(false))(html,')}`)
    for (const lang of ['en', 'zh-TW', 'zh-CN']) {
      const run = flag => execFileSync(process.execPath, [script, flag, '--lang', lang], { encoding: 'utf8', env: { ...process.env, CLAUDE_PROGRESS_FILE: board.path, NO_COLOR: '1' } })
      const chat = run('--chat')
      assert.ok(!chat.includes('PDF  or') && !chat.includes('PDF or HTML?'), chat)
      const document = JSON.parse(run('--json'))
      assert.equal(document.counts.needs, 0)
      assert.deepEqual(document.needs, [])
      assert.equal(readFileSync(join(board.dir, 'progress-answered.json'), 'utf8'), saved['progress-answered.json'])
      assert.equal(readFileSync(join(board.dir, 'progress-questions.json'), 'utf8'), saved['progress-questions.json'])
    }
    const restored = await model()
    const hidden = restored.hidden.find(one => one.agent === 'codex')
    assert.equal((await board.call('POST', '/api/act', { body: { key: hidden.key, type: 'unhide' } })).status, 200)
    assert.equal((await model()).asks.some(one => one.agent === 'codex'), true)
  } finally {
    await board.close()
  }
})

test('the terminal board and the page retire a resolution once the agent ticks its step', { timeout: 30_000 }, async () => {
  for (const surface of ['terminal', 'page']) {
    const dir = surface === 'terminal' ? mkdtempSync(join(tmpdir(), 'board-resolve-')) : null
    const board = dir === null ? await page() : { dir, path: join(dir, 'progress.md'), close: async () => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) }
    try {
      const script = join(board.dir, 'agent-board.mjs')
      if (surface === 'terminal') writeFileSync(script, `globalThis.AGENT_BOARD = ${JSON.stringify({ path: board.path, lang: 'en' })}\n${BOARD_SCRIPT}`)
      const observe = async () => surface === 'terminal'
        ? execFileSync(process.execPath, [script, '--keys', ''], { env: { ...process.env, CLAUDE_PROGRESS_FILE: '', NO_COLOR: '1' }, encoding: 'utf8' })
        : (await board.call('GET', '/api/board')).json().model
      writeFileSync(board.path, FILE)
      await observe()
      const file = join(board.dir, 'progress-questions.json')
      const ledger = JSON.parse(readFileSync(file, 'utf8'))
      const original = ledger.records.find(record => record.words === 'Per-key limit — 100 or 300 a minute?')
      assert.ok(original, surface)
      const resolved = { ...original, isUnresolved: false, isWaiting: false, isPresent: false, resolvedAt: Date.now() }
      const capture = JSON.stringify({ version: 1, disposition: 'resolved', record: resolved }) + '\n'
      const hash = createHash('sha256').update(capture).digest('hex')
      writeFileSync(join(board.dir, `progress-questions-source-${hash}.json`), capture)
      const retired = join(board.dir, `progress-questions-retired-${createHash('sha256').update(original.id).digest('hex')}.json`)
      for (let poll = 0; poll < 2; poll += 1) {
        await observe()
        assert.equal(existsSync(retired), false, `${surface}: Resolve lasts while the question remains`)
      }
      const saved = readFileSync(file, 'utf8')
      writeFileSync(board.path, FILE.replace('- [?]', '- [x]'))
      await observe()
      assert.equal(existsSync(retired), true, `${surface}: completing the step retires its resolution`)
      writeFileSync(file, saved)
      writeFileSync(board.path, FILE)
      const shown = await observe()
      const renewed = JSON.parse(readFileSync(file, 'utf8')).records.find(record => record.words === original.words && record.isUnresolved && record.isWaiting)
      assert.ok(renewed, `${surface}: stale ledger replay cannot hide the renewed question`)
      assert.notEqual(renewed.id, original.id)
      if (surface === 'terminal') assert.ok(shown.includes('1 waiting'), shown)
      else assert.ok(shown.asks.some(ask => ask.text === 'Per-key limit'))
    } finally {
      await board.close()
    }
  }
})

test('a restarted served board applies immutable retirement evidence after stale active ledger replay', { timeout: 30_000 }, async () => {
  let board = await page(`\n## billing\n<!-- auto session=d4e5f6a7 agent=codex state=waiting updated=RECENT -->\n### Ship invoice\n- [?] Publish invoice?\n<!-- /auto session=d4e5f6a7 -->\n`)
  try {
    const model = async () => servedModel(await board.call('GET', '/api/board'))
    const first = (await model()).asks.find(one => one.agent === 'codex')
    assert.equal((await board.call('POST', '/api/act', { body: { key: first.key, type: 'hide' } })).status, 200)
    const oldLedger = readFileSync(join(board.dir, 'progress-questions.json'), 'utf8')
    const oldHide = readFileSync(join(board.dir, 'progress-answered.json'), 'utf8')
    const waiting = readFileSync(board.path, 'utf8')
    writeFileSync(board.path, waiting.replace('- [?] Publish invoice?', '- [x] Publish invoice?'))
    await model()
    writeFileSync(board.path, waiting)
    const renewed = (await model()).asks.find(one => one.agent === 'codex')
    assert.ok(renewed)
    assert.equal((await board.call('POST', '/api/act', { body: { key: renewed.key, type: 'hide' } })).status, 200)
    const proofs = Object.fromEntries(readdirSync(board.dir).filter(name => /^progress-questions-retired-/.test(name)).map(name => [name, readFileSync(join(board.dir, name), 'utf8')]))
    assert.ok(Object.keys(proofs).length > 0)
    await board.close()
    board = await page()
    writeFileSync(board.path, waiting)
    writeFileSync(join(board.dir, 'progress-questions.json'), oldLedger)
    writeFileSync(join(board.dir, 'progress-answered.json'), oldHide)
    for (const [name, text] of Object.entries(proofs)) writeFileSync(join(board.dir, name), text)
    assert.equal((await model()).asks.some(one => one.agent === 'codex'), true)
    const proof = Object.keys(proofs)[0]
    writeFileSync(join(board.dir, proof), '{')
    const visible = (await model()).asks.find(one => one.agent === 'codex')
    assert.ok(visible)
    const refused = await board.call('POST', '/api/act', { body: { key: visible.key, type: 'hide' } })
    assert.equal(refused.status, 409)
    assert.equal(readFileSync(join(board.dir, proof), 'utf8'), '{')
  } finally {
    await board.close()
  }
})

test('a local board stays available by default while an explicit idle timeout closes only that server', { timeout: 30_000 }, async () => {
  const persistent = await page()
  const timed = await page('', {}, ['--idle-minutes', '0.02'])
  try {
    assert.equal((await persistent.call('GET', '/api/ping')).json().idleMs, 0)
    assert.equal((await timed.call('GET', '/api/ping')).json().idleMs, 1200)
    // The footer carries no reopen line: a board that stays running says nothing about it.
    assert.ok(!(await persistent.call('GET', '/?t=' + persistent.token)).body.includes('The local board stays running'))
    assert.ok((await timed.call('GET', '/?t=' + timed.token)).body.includes('after 0.02 minutes unused'))
    await new Promise(done => setTimeout(done, 2600))
    assert.equal((await persistent.call('GET', '/api/board')).status, 200)
    assert.equal(await Promise.race([timed.exited, new Promise(done => setTimeout(() => done('still running'), 2500))]), 0)
    assert.equal(existsSync(timed.served), false)
  } finally { await persistent.close(); await timed.close() }
})

test('the page answers only with its token and its own host, and closing it stops the server', { timeout: 30_000 }, async () => {
  const board = await page()
  try {
    const { port, token, call } = board
    const home = await call('GET', `/?t=${token}`, { headers: { 'x-board-token': '' } })
    assert.equal(home.status, 200)
    assert.match(String(home.headers['content-security-policy']), /script-src 'nonce-[^']+'/)
    assert.equal(home.headers['referrer-policy'], 'no-referrer')
    assert.equal((await call('GET', '/?t=wrong', { headers: { 'x-board-token': '' } })).status, 403)
    assert.equal((await call('GET', '/api/board', { headers: { 'x-board-token': 'wrong' } })).status, 403)
    assert.equal((await call('GET', '/api/board', { headers: { host: `rebind.example:${port}` } })).status, 421)
    assert.equal((await call('POST', '/api/tidy', { body: {}, headers: { origin: 'https://evil.example' } })).status, 403)
    assert.equal((await call('POST', '/api/tidy', { body: {}, headers: { 'content-type': 'text/plain' } })).status, 415)
    assert.equal((await call('POST', '/api/clean', { body: {}, headers: { origin: 'https://evil.example' } })).status, 403)
    assert.equal((await call('POST', '/api/clean', { body: {}, headers: { 'content-type': 'text/plain' } })).status, 415)
    assert.equal((await call('GET', '/api/board')).status, 200)
    assert.ok(existsSync(board.served))
    assert.equal((await call('POST', '/api/close', { body: {} })).status, 200)
    assert.equal(await board.exited, 0)
    assert.ok(!existsSync(board.served))
  } finally {
    await board.close()
  }
})

test('ticking and tidying from the page write progress.md the way the pane does, and a pasted block is merged into it', { timeout: 30_000 }, async () => {
  const board = await page()
  try {
    const { path, call, rowOf } = board
    // The page sends the step it showed; once that step is done, the next one is not ticked in its place.
    const { key: fabrikam, fp } = await rowOf('Fabrikam fellowship')
    assert.equal((await call('POST', '/api/act', { body: { key: fabrikam, type: 'tick', text: 'Draft the statement', fp } })).status, 409)
    const ticked = await call('POST', '/api/act', { body: { key: fabrikam, type: 'tick', text: 'Ask two referees', fp } })
    assert.equal(ticked.status, 200, ticked.body)
    assert.equal(ticked.json().note, 'Done: “Ask two referees”.')
    assert.ok(readFileSync(path, 'utf8').includes('- [x] Ask two referees'))
    const journal = readdirSync(board.dir).find(name => name.includes('-journal-'))
    assert.ok(journal && readFileSync(join(board.dir, journal), 'utf8').includes('Job search · Fabrikam fellowship · Ask two referees'))
    // A line that is gone since the page drew it is refused, not taken for another.
    assert.equal((await call('POST', '/api/act', { body: { key: 'row:gone', type: 'tick' } })).status, 409)
    const tidied = await call('POST', '/api/tidy', { body: {} })
    assert.equal(tidied.status, 200, tidied.body)
    const left = readFileSync(path, 'utf8')
    assert.ok(!left.includes('c3d4e5f6') && !left.includes('Fabrikam fellowship'), left)
    // The closed Grok session still has its three days.
    assert.ok(left.includes('session=b2c3d4e5'))
    const archive = readdirSync(board.dir).find(name => name.includes('-archive-'))
    const kept = archive ? readFileSync(join(board.dir, archive), 'utf8') : ''
    assert.ok(kept.includes('### Fix the broken links') && kept.includes('### Fabrikam fellowship'), kept)
    // Archived at the person's word, the task carries today's date, not the day before.
    const now = new Date()
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
    assert.ok(kept.includes(`## Job search · ${today}\n### Fabrikam fellowship`), kept)
    // What a chat prints, fence and all, is merged under its project.
    const at = ago(60_000)
    const block = `## launch\n<!-- auto session=c0ffee12 agent=muse state=waiting updated=${at} -->\n### Draft the launch post\n- [x] Outline\n- [?] Ship it Friday, OK?\n<!-- /auto session=c0ffee12 -->`
    const pasted = await call('POST', '/api/paste', { body: { text: `Here it is:\n\`\`\`\n${block}\n\`\`\`\n` } })
    assert.equal(pasted.status, 200, pasted.body)
    assert.ok(readFileSync(path, 'utf8').includes('## launch\n\n<!-- auto session=c0ffee12 agent=muse state=waiting updated='))
    assert.ok(readFileSync(path, 'utf8').includes(`updated=${at}`))
    const refused = await call('POST', '/api/paste', { body: { text: block.replaceAll('c0ffee12', 'b2c3d4e5') } })
    assert.equal(refused.status, 409)
    assert.ok(readFileSync(path, 'utf8').includes(`resume=${GROK_ID}`))
    // Matching an agent's name does not grant a pasted block its local ownership.
    const beforeSpoof = readFileSync(path, 'utf8')
    const spoofed = await call('POST', '/api/paste', { body: { text: block.replaceAll('c0ffee12', 'b2c3d4e5').replace('agent=muse', 'agent=grok') } })
    assert.equal(spoofed.status, 409)
    assert.equal(readFileSync(path, 'utf8'), beforeSpoof)
  } finally {
    await board.close()
  }
})

test('ticking twin steps from the page ticks each line it showed', { timeout: 30_000 }, async () => {
  const board = await page(`
## home
### Draft the notes
- [ ] Draft the notes
- [ ] Draft the notes
`)
  try {
    const { path, call, rowOf } = board
    const row = await rowOf('Draft the notes')
    const lines = row.steps.filter(step => step.status !== 'done' && step.status !== 'cancelled').map(step => step.fileLine)
    assert.equal(lines.length, 2)
    assert.ok(lines.every(line => typeof line === 'number'), 'the board names each step by its file line')
    // The second twin first: its press must not tick the first line.
    const second = await call('POST', '/api/act', { body: { key: row.key, type: 'tick', text: 'Draft the notes', line: lines[1], fp: row.tickFp } })
    assert.equal(second.status, 200, second.body)
    let left = readFileSync(path, 'utf8').split('\n')
    assert.match(left[lines[1]], /^- \[x\] Draft the notes <!-- done \d{4}-\d\d-\d\d -->$/)
    assert.equal(left[lines[0]], '- [ ] Draft the notes')
    // Then the first twin, with the board drawn again.
    const again = await rowOf('Draft the notes')
    const first = await call('POST', '/api/act', { body: { key: again.key, type: 'tick', text: 'Draft the notes', line: lines[0], fp: again.tickFp } })
    assert.equal(first.status, 200, first.body)
    left = readFileSync(path, 'utf8').split('\n')
    assert.match(left[lines[0]], /^- \[x\] Draft the notes <!-- done \d{4}-\d\d-\d\d -->$/)
  } finally {
    await board.close()
  }
})

test('fresh untitled checkbox presses from the page tick the second twin and then the first', { timeout: 30_000 }, async () => {
  const board = await page('## Untitled project\n- [ ] Inspect the map\n- [ ] Inspect the map\n')
  try {
    for (const index of [1, 0]) {
      const row = (await board.rows()).find(one => one.project === 'Untitled project' && one.title === EN.unnamed)
      assert.ok(row)
      const step = row.steps[index]
      const response = await board.call('POST', '/api/act', { body: { key: row.key, type: 'tick', text: step.text, line: step.fileLine, fp: row.tickFp } })
      assert.equal(response.status, 200, response.body)
      const lines = readFileSync(board.path, 'utf8').split('\n')
      assert.match(lines[step.fileLine], /^- \[x\] Inspect the map <!-- done \d{4}-\d\d-\d\d -->$/)
      if (index === 1) assert.equal(lines[row.steps[0].fileLine], '- [ ] Inspect the map')
    }
  } finally {
    await board.close()
  }
})

test('a saved checkbox press refuses after another card moves its twin lines (#1204)', { timeout: 30_000 }, async () => {
  const board = await page('## home\n### Earlier card\n- [ ] Check the sample\n### Twin steps\n- [ ] Inspect the map\n- [ ] Inspect the map\n')
  try {
    const { path, call, rowOf } = board
    const row = await rowOf('Twin steps')
    const request = { key: row.key, type: 'tick', text: 'Inspect the map', line: row.steps[1].fileLine, fp: row.tickFp }
    const shifted = readFileSync(path, 'utf8').replace('### Twin steps', '> Synthetic extra context\n### Twin steps')
    writeFileSync(path, shifted)
    const stale = await call('POST', '/api/act', { body: request })
    assert.equal(stale.status, 409)
    assert.equal(readFileSync(path, 'utf8'), shifted, 'refusing the stale checkbox must not write either twin')
    const fresh = await rowOf('Twin steps')
    const ticked = await call('POST', '/api/act', { body: { ...request, fp: fresh.tickFp, line: fresh.steps[1].fileLine } })
    assert.equal(ticked.status, 200, ticked.body)
    const left = readFileSync(path, 'utf8').split('\n')
    assert.equal(left[fresh.steps[0].fileLine], '- [ ] Inspect the map')
    assert.match(left[fresh.steps[1].fileLine], /^- \[x\] Inspect the map <!-- done \d{4}-\d\d-\d\d -->$/)
  } finally {
    await board.close()
  }
})

for (const ordering of ['lock', 'retry', 'readback', 'replacement', 'folded-visible', 'folded-lock', 'card-lock', 'card-readback', 'untitled-lock']) test('a checkbox keeps its original twin through the actual write boundary: ' + ordering, { timeout: 30_000 }, async () => {
  const isLocked = ordering.endsWith('lock')
  const isCards = ordering.startsWith('card-')
  const isHiddenNext = ordering === 'folded-lock'
  const isFoldedVisible = ordering === 'folded-visible'
  const isUntitled = ordering === 'untitled-lock'
  const faults = mkdtempSync(join(tmpdir(), 'board-checkbox-write-'))
  const preload = join(faults, 'boundary.cjs')
  const armed = join(faults, 'armed')
  const blocked = join(faults, 'blocked')
  const release = join(faults, 'release')
  const injected = join(faults, 'injected')
  const env = { NODE_OPTIONS: '--require ' + JSON.stringify(preload), AGENT_BOARD_TEST_CHECKBOX_PROGRESS: '' }
  writeFileSync(preload, `const fs = require('node:fs')
const { syncBuiltinESMExports } = require('node:module')
const progress = process.env.AGENT_BOARD_TEST_CHECKBOX_PROGRESS
const arm = ${JSON.stringify(armed)}, blocked = ${JSON.stringify(blocked)}, injected = ${JSON.stringify(injected)}
const ordering = ${JSON.stringify(ordering)}
const open = fs.openSync, rename = fs.renameSync
const change = () => {
  const before = fs.readFileSync(progress, 'utf8')
  const after = ordering === 'replacement'
    ? before.replace('### Twin steps', '### Replacement task')
    : before.replace('### Twin steps', '> Synthetic extra context\\n### Twin steps')
  fs.writeFileSync(progress, after)
  fs.writeFileSync(injected, '')
}
fs.openSync = (file, ...args) => {
  try { return open(file, ...args) } catch (error) {
    if (ordering.endsWith('lock') && String(file) === progress + '.agent-board-lock' && error.code === 'EEXIST' && fs.existsSync(arm) && !fs.existsSync(blocked)) fs.writeFileSync(blocked, '')
    throw error
  }
}
fs.renameSync = (from, to, ...args) => {
  const controlled = !ordering.endsWith('lock') && ordering !== 'folded-visible' && String(to) === progress && fs.existsSync(arm) && !fs.existsSync(injected)
  if (controlled && !ordering.endsWith('readback')) {
    change()
    throw Object.assign(new Error('synthetic competing write before rename'), { code: 'EPERM' })
  }
  const result = rename(from, to, ...args)
  if (controlled) change()
  return result
}
syncBuiltinESMExports()
`)
  let board, holder, holderExit, watcher
  try {
    const twins = '### Twin steps\n- [ ] Inspect the map\n- [ ] Inspect the map\n'
    const manual = isUntitled ? '## Untitled project\n' + twins.replace('### Twin steps\n', '') : isCards ? twins.repeat(2) : isHiddenNext ? '### Twin steps\n' + Array.from({ length: 5 }, (_, i) => '- [ ] Ordinary step ' + i + '\n').join('') + '- [~] Inspect the map\n- [~] Inspect the map\n' : isFoldedVisible ? '### Twin steps\n- [x] Completed one\n- [x] Completed two\n' + '- [ ] Inspect the map\n'.repeat(6) : twins
    board = await page('## home\n### Earlier card\n- [ ] Check the sample\n' + manual, env, [], undefined, BOARD_SCRIPT, (_dir, path) => { env.AGENT_BOARD_TEST_CHECKBOX_PROGRESS = path })
    const row = isUntitled ? (await board.rows()).find(one => one.project === 'Untitled project' && one.title === EN.unnamed) : isCards ? (await board.rows()).filter(one => one.title === 'Twin steps').at(-1) : await board.rowOf('Twin steps')
    const before = readFileSync(board.path, 'utf8')
    const shifted = isUntitled ? before.replace('## Untitled project', '> Synthetic extra context\n## Untitled project') : isFoldedVisible ? before : isHiddenNext ? before.replace('- [ ] Check the sample\n', '') : before.replace('### Twin steps', '> Synthetic extra context\n### Twin steps')
    const replaced = before.replace('### Twin steps', '### Replacement task')
    const at = before.lastIndexOf('### Twin steps')
    const changedCard = before.slice(0, at) + before.slice(at).replace('### Twin steps\n', '### Twin steps\n> Changed selected card\n')
    const visible = row.steps.filter(step => step.text === 'Inspect the map' && typeof step.fileLine === 'number')
    const body = { key: row.key, type: 'tick', text: 'Inspect the map', line: isHiddenNext ? row.nextFileLine : visible[1].fileLine, fp: row.tickFp }
    if (isHiddenNext) assert.ok(row.steps.every(step => step.fileLine !== row.nextFileLine), 'the primary target is outside the folded display')
    if (isLocked) {
      const worker = join(faults, 'holder.mjs')
      writeFileSync(worker, `import { withLocalLock } from ${JSON.stringify(new URL('../scripts/local-lock.ts', import.meta.url).href)}
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
const ordering = ${JSON.stringify(ordering)}
withLocalLock(${JSON.stringify(board.path + '.agent-board-lock')}, () => {
  process.stdout.write('held\\n')
  const deadline = Date.now() + 5000
  while (!existsSync(${JSON.stringify(release)})) {
    if (Date.now() >= deadline) throw new Error('CONTROL_NOT_RELEASED')
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5)
  }
  const file = ${JSON.stringify(board.path)}
  const before = readFileSync(file, 'utf8')
  const at = before.lastIndexOf('### Twin steps')
  const after = ordering === 'untitled-lock' ? before.replace('## Untitled project', '> Synthetic extra context\\n## Untitled project') : ordering === 'folded-lock' ? before.replace('- [ ] Check the sample\\n', '') : ordering === 'card-lock' ? before.slice(0, at) + before.slice(at).replace('### Twin steps\\n', '### Twin steps\\n> Changed selected card\\n') : before.replace('### Twin steps', '> Synthetic extra context\\n### Twin steps')
  writeFileSync(file, after)
})
`)
      holder = spawn(process.execPath, [worker], { env: { ...process.env, CLAUDE_PROGRESS_FILE: '' }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
      holderExit = new Promise((done, fail) => { holder.once('error', fail); holder.once('exit', done) })
      const held = new Promise(done => holder.stdout.once('data', done))
      await Promise.race([held, holderExit.then(code => { throw new Error('the lock holder exited before its barrier: ' + code) })])
    }
    const observed = !isLocked ? null : new Promise((done, fail) => {
      watcher = fs.watch(faults, () => { if (existsSync(blocked)) done() })
      watcher.on('error', fail)
    })
    writeFileSync(armed, '')
    const sent = board.call('POST', '/api/act', { body })
    if (isLocked) {
      // The real server must already have failed to acquire the real shared lock.
      await Promise.race([observed, sent.then(() => { throw new Error('the action ended before the blocked lock boundary') })])
      writeFileSync(release, '')
      assert.equal(await holderExit, 0)
    }
    const response = await sent
    const after = readFileSync(board.path, 'utf8')
    if (!isLocked && !isFoldedVisible) assert.ok(existsSync(injected), 'the competing write must reach the intended production boundary')
    const journal = readdirSync(board.dir).filter(name => /^progress-journal-/.test(name)).map(name => readFileSync(join(board.dir, name), 'utf8')).join('\n')
    if (ordering === 'replacement' || ordering === 'card-lock') {
      assert.equal(response.status, 409, 'a replaced task must not receive the old checkbox press')
      assert.equal(after, ordering === 'card-lock' ? changedCard : replaced)
      assert.doesNotMatch(journal, /Inspect the map/, 'a refused tentative tick must not leave a false journal entry')
    } else if (response.status === 409) {
      assert.equal(ordering.endsWith('readback') || isFoldedVisible, false, 'a landed tick or a fresh visible checkbox must remain a single completed action')
      assert.equal(after, shifted)
      assert.doesNotMatch(journal, /Inspect the map/)
    } else if (isCards || isHiddenNext || isFoldedVisible || isUntitled) {
      assert.equal(response.status, 200, response.body)
      const expected = shifted.split('\n')
      const header = isUntitled ? expected.indexOf('## Untitled project') : isCards ? expected.lastIndexOf('### Twin steps') : expected.indexOf('### Twin steps')
      const target = header + (isHiddenNext ? 6 : isFoldedVisible ? 4 : 2)
      const raw = isHiddenNext ? '- [~] Inspect the map' : '- [ ] Inspect the map'
      assert.equal(expected[target], raw)
      const actual = after.split('\n')
      assert.match(actual[target], /^- \[x\] Inspect the map <!-- done \d{4}-\d\d-\d\d -->$/)
      actual[target] = raw
      assert.equal(actual.join('\n'), shifted, 'only the original selected source checkbox may change')
      assert.equal(journal.split('\n').filter(line => line.includes('Inspect the map')).length, 1)
    } else {
      assert.equal(response.status, 200, response.body)
      const lines = after.split('\n')
      const task = lines.indexOf('### Twin steps')
      assert.equal(lines[task + 1], '- [ ] Inspect the map', 'the first twin must remain open after the original second-twin press')
      assert.match(lines[task + 2], /^- \[x\] Inspect the map <!-- done \d{4}-\d\d-\d\d -->$/)
      assert.equal(after.replace(/- \[x\] Inspect the map <!-- done \d{4}-\d\d-\d\d -->/, '- [ ] Inspect the map'), shifted)
    }
  } finally {
    watcher?.close()
    if (holder !== undefined && holder.exitCode === null) {
      writeFileSync(release, '')
      const timer = setTimeout(() => holder.kill(), 5000)
      try { await holderExit } finally { clearTimeout(timer) }
    }
    if (board !== undefined) await board.close()
    rmSync(faults, { recursive: true, force: true })
  }
})

test('ticking the next step from the page still works when the step list folded it out of view', { timeout: 30_000 }, async () => {
  const board = await page(`
## home
### Long haul
- [ ] Step one
- [ ] Step two
- [ ] Step three
- [ ] Step four
- [ ] Step five
- [~] Step six
- [ ] Step seven
`)
  try {
    const { path, call, rowOf } = board
    const row = await rowOf('Long haul')
    // The doing step is the next one, and the list shows only the first five open steps.
    assert.equal(row.next, 'Step six')
    assert.equal(typeof row.nextFileLine, 'number')
    assert.ok(row.steps.every(step => step.fileLine !== row.nextFileLine), 'the next step is folded out of the shown steps')
    const ticked = await call('POST', '/api/act', { body: { key: row.key, type: 'tick', text: row.next, line: row.nextFileLine, fp: row.tickFp } })
    assert.equal(ticked.status, 200, ticked.body)
    const left = readFileSync(path, 'utf8').split('\n')
    assert.match(left[row.nextFileLine], /^- \[x\] Step six <!-- done \d{4}-\d\d-\d\d -->$/)
    assert.equal(left[row.steps[0].fileLine], '- [ ] Step one')
  } finally {
    await board.close()
  }
})

const relayFragment = (at, state = 'waiting', step = '- [?] Ship it Friday, OK?') => `## launch\n<!-- auto session=c0ffee12 agent=muse state=${state} updated=${at} -->\n### Draft the launch post\n${step}\n<!-- /auto session=c0ffee12 -->`

test('a block filled in from the web-chat guide is accepted', { timeout: 30_000 }, async () => {
  // Run the actual CLI sources in the scratch directory, before the maintainer rebuilds the bundle.
  const root = new URL('../', import.meta.url).href
  const source = `import { registerHooks, stripTypeScriptTypes } from 'node:module'
import { readFileSync } from 'node:fs'
registerHooks({ resolve(specifier, context, nextResolve) {
  if (context.parentURL?.startsWith(${JSON.stringify(root)}) && /^\\.\\.?\\//.test(specifier) && !/\\.[a-z]+$/i.test(specifier)) return nextResolve(specifier + '.ts', context)
  return nextResolve(specifier, context)
}, load(url, context, nextLoad) {
  if (url.startsWith(${JSON.stringify(root)}) && url.endsWith('.ts')) return { format: 'module', source: stripTypeScriptTypes(readFileSync(new URL(url), 'utf8'), { mode: 'transform' }), shortCircuit: true }
  return nextLoad(url, context)
} })
await import(${JSON.stringify(new URL('../scripts/board-cli.ts', import.meta.url).href)})
`
  const board = await page('', {}, [], undefined, source, undefined, tmpdir())
  try {
    const home = await board.call('GET', `/?t=${board.token}`)
    assert.equal(home.status, 200, home.body)
    const guide = readFileSync(new URL('../docs/REMOTE_REPORTERS.md', import.meta.url), 'utf8').replaceAll('\r\n', '\n')
    const prompt = guide.split('### Chat relay: a prompt to paste')[1].split('```text\n')[1].split('\n```')[0]
    // One second in the past: the board refuses any source time ahead of its own clock, and this test's
    // process and the board's can read a few milliseconds apart on Windows (#954).
    const text = prompt.slice(prompt.indexOf('## <project>'), prompt.indexOf('<!-- /auto session=<ID> -->') + '<!-- /auto session=<ID> -->'.length)
      .replaceAll('<project>', 'Synthetic relay').replaceAll('<ID>', 'a561cafe').replaceAll('<name>', 'muse')
      .replace('<working|waiting|done|ended>', 'working').replace('<UTC time, like 2026-10-17T08:10:52Z>', new Date(Date.now() - 1000).toISOString())
      .replace('<the outcome, in plain words>', 'Synthetic web chat report').replace('<one line on why this work exists>', 'Synthetic relay check')
      .replace('<a finished step>', 'Synthetic finished').replace('<the step you are on>', 'Synthetic current')
      .replace('<a step that needs me>', 'Synthetic question').replace('<one line saying what you need>', 'Choose a synthetic option')
      .replace('<the next step>', 'Synthetic next')
      .replace('<!-- /auto session=a561cafe -->', '- [>] Synthetic dependency\n- [!] Synthetic blocker\n- [-] Synthetic cancelled\n<!-- /auto session=a561cafe -->')
    const result = await board.call('POST', '/api/paste', { body: { text } })
    assert.equal(result.status, 200, result.body)
    assert.ok(readFileSync(board.path, 'utf8').includes('### Synthetic web chat report'))
  } finally { await board.close() }
})

test('a pasted block naming itself claude is refused with a line that says so', { timeout: 30_000 }, async () => {
  const words = {
    en: 'The agent name "claude" is reserved for Claude Code. Ask the web chat to use "claude-web", then paste again.',
    'zh-TW': '代理名稱「claude」保留給 Claude Code 使用。請網頁聊天改用「claude-web」，再貼一次。',
    'zh-CN': '代理名称“claude”保留给 Claude Code 使用。请网页聊天改用“claude-web”，再粘贴一次。',
  }
  for (const [lang, reason] of Object.entries(words)) {
    const board = await page('', {}, ['--lang', lang])
    try {
      const before = '# Progress\n\n## launch\n'
      writeFileSync(board.path, before)
      await board.call('GET', '/api/board')
      const files = readdirSync(board.dir).sort()
      const mtime = statSync(board.path).mtimeMs
      const text = relayFragment(ago(60_000)).replace('agent=muse', 'agent=claude')
      const refused = await board.call('POST', '/api/paste', { body: { text } })
      assert.equal(refused.status, 409, refused.body)
      assert.ok(refused.json().note.includes(reason), refused.json().note)
      assert.equal(readFileSync(board.path, 'utf8'), before)
      assert.equal(statSync(board.path).mtimeMs, mtime)
      assert.deepEqual(readdirSync(board.dir).sort(), files)
      const model = (await board.call('GET', '/api/board')).json().model
      const html = (await board.call('GET', `/?t=${board.token}`)).body
      const dom = await pageDom(html, model, { post: async request => {
        const result = await board.call('POST', request.path, { body: request.body })
        return { ok: result.status === 200, json: async () => result.json() }
      } })
      dom.paste(text)
      await dom.settle()
      assert.ok(dom.node('note').textContent.includes(reason), dom.node('note').textContent)
      assert.equal(readFileSync(board.path, 'utf8'), before)
      const accepted = await board.call('POST', '/api/paste', { body: { text: text.replace('agent=claude', 'agent=claude-web') } })
      assert.equal(accepted.status, 200, accepted.body)
      assert.match(readFileSync(board.path, 'utf8'), /agent=claude-web/)
    } finally { await board.close() }
  }
})

test('the board script refuses a pasted working block with a weeks-old clock in every language and writes nothing', { timeout: 30_000 }, async () => {
  const notes = { en: /21 days behind.*nothing was written/i, 'zh-TW': /慢了 21 天.*未寫入/, 'zh-CN': /慢了 21 天.*未写入/ }
  for (const [lang, note] of Object.entries(notes)) {
    const board = await page('', {}, ['--lang', lang])
    try {
      const before = '# Progress\n\n## launch\n'
      writeFileSync(board.path, before)
      await board.call('GET', '/api/board')
      const files = readdirSync(board.dir).sort()
      const mtime = statSync(board.path).mtimeMs
      for (const state of ['working', 'waiting']) {
        // An hour past 21 days, so a small clock step between the test and the board cannot turn the day count into 20 (#493).
        const fragment = relayFragment(ago(21 * 24 * 60 * 60 * 1000 + 60 * 60 * 1000), state, '- [~] Outline')
        const result = await board.call('POST', '/api/paste', { body: { text: fragment } })
        assert.equal(result.status, 409, result.body)
        assert.match(result.json().note, note)
        assert.doesNotMatch(result.json().note, /c0ffee12|progress\.md|launch/)
        assert.equal(readFileSync(board.path, 'utf8'), before)
        assert.equal(statSync(board.path).mtimeMs, mtime)
        assert.deepEqual(readdirSync(board.dir).sort(), files)
      }
      // The board exposes tidy through its page, rather than a --tidy CLI flag.
      const tidied = await board.call('POST', '/api/tidy', { body: {} })
      assert.equal(tidied.status, 200, tidied.body)
      assert.equal(readFileSync(board.path, 'utf8'), before)
      assert.deepEqual(readdirSync(board.dir).sort(), files)
      assert.equal(files.some(name => name.includes('-archive-')), false)
    } finally { await board.close() }
  }
})

test('chat relay keeps newer progress and refuses an older question on both local and LAN imports', { timeout: 30_000 }, async t => {
  const board = await page()
  try {
    const local = text => board.call('POST', '/api/paste', { body: { text } })
    const senders = [local]
    const opened = await board.call('POST', '/api/lan', { body: {} })
    if (opened.status === 200) {
      const lan = new URL(opened.json().url)
      senders.push(text => fetchAt(lan.hostname, Number(lan.port), 'POST', '/api/paste', { 'x-board-token': lan.searchParams.get('t') }, { text }))
    } else t.diagnostic('No private network address: LAN listener untested; loopback path still exercised.')
    const newer = new Date(Date.now() - 60_000).toISOString()
    const older = new Date(Date.now() - 120_000).toISOString()
    assert.equal((await local(relayFragment(newer, 'done', '- [x] Ship it Friday'))).status, 200)
    const before = readFileSync(board.path, 'utf8')
    assert.ok(before.includes(`updated=${newer}`), 'source timestamp must survive import')
    for (const send of senders) {
      const result = await send(relayFragment(older))
      assert.equal(result.status, 409, result.body)
      assert.match(result.json().note, /older/i)
      assert.equal(readFileSync(board.path, 'utf8'), before)
    }
  } finally { await board.close() }
})

test('chat relay repeated imports change neither bytes nor freshness and equal-time edits conflict', { timeout: 30_000 }, async () => {
  const board = await page()
  try {
    const at = new Date(Date.now() - 60_000).toISOString()
    const fragment = relayFragment(at)
    assert.equal((await board.call('POST', '/api/paste', { body: { text: fragment } })).status, 200)
    const before = readFileSync(board.path, 'utf8')
    utimesSync(board.path, 1, 1)
    const mtime = statSync(board.path).mtimeMs
    const repeated = await board.call('POST', '/api/paste', { body: { text: fragment } })
    assert.equal(repeated.status, 200, repeated.body)
    assert.match(repeated.json().note, /unchanged/i)
    assert.equal(readFileSync(board.path, 'utf8'), before)
    assert.equal(statSync(board.path).mtimeMs, mtime)
    const conflict = await board.call('POST', '/api/paste', { body: { text: relayFragment(at, 'done', '- [x] Ship it Friday') } })
    assert.equal(conflict.status, 409, conflict.body)
    assert.match(conflict.json().note, /same source time/i)
    assert.equal(readFileSync(board.path, 'utf8'), before)
  } finally { await board.close() }
})

test('chat relay refuses unknown and future source clocks without inventing an update time', { timeout: 30_000 }, async () => {
  const board = await page()
  try {
    const before = readFileSync(board.path, 'utf8')
    for (const at of ['', 'not-a-time', '2026-02-30T00:00:00Z', '2026-01-01T00:00:00', new Date(Date.now() + 60_000).toISOString()]) {
      const result = await board.call('POST', '/api/paste', { body: { text: relayFragment(at) } })
      assert.equal(result.status, 409, at + ': ' + result.body)
      assert.match(result.json().note, /source time|clock/i)
      assert.equal(readFileSync(board.path, 'utf8'), before)
    }
  } finally { await board.close() }
})

test('chat relay reviews unknown historical clocks and rejects confirmations after either report changes', { timeout: 30_000 }, async () => {
  const board = await page()
  try {
    const before = readFileSync(board.path, 'utf8')
    const old = relayFragment('unknown', 'working', '- [ ] Review the draft')
    writeFileSync(board.path, before + '\n' + old + '\n')
    const incoming = relayFragment(new Date(Date.now() - 60_000).toISOString(), 'done', '- [x] Review the draft')
    const send = body => board.call('POST', '/api/paste', { body })
    const first = await send({ text: incoming })
    assert.equal(first.status, 409, first.body)
    const { review } = first.json()
    assert.ok(review.token && review.current.includes('- [ ]') && review.incoming.includes('- [x]'))
    assert.ok(!review.current.includes('session='))
    assert.equal(readFileSync(board.path, 'utf8'), before + '\n' + old + '\n')
    assert.equal((await send({ text: incoming, reviewToken: 'approved' })).status, 409)
    const changed = await send({ text: incoming.replace('Review the draft', 'Other report'), reviewToken: review.token })
    assert.equal(changed.status, 409)
    writeFileSync(board.path, before + '\n' + old.replace('Review the draft', 'Changed meanwhile') + '\n')
    assert.equal((await send({ text: incoming, reviewToken: review.token })).status, 409)
    const fresh = await send({ text: incoming })
    const accepted = await send({ text: incoming, reviewToken: fresh.json().review.token })
    assert.equal(accepted.status, 200, accepted.body)
    assert.ok(readFileSync(board.path, 'utf8').startsWith(before))
    const newer = incoming.replace(/updated=\S+/, 'updated=' + new Date(Date.now() - 30_000).toISOString())
    assert.equal((await send({ text: newer })).status, 200)
    const latest = readFileSync(board.path, 'utf8')
    // A past review cannot override reliable newer state or local ownership.
    assert.equal((await send({ text: incoming, reviewToken: fresh.json().review.token })).status, 409)
    assert.equal(readFileSync(board.path, 'utf8'), latest)
    writeFileSync(board.path, latest.replace('agent=muse state=done', 'agent=muse owner=local state=done'))
    assert.equal((await send({ text: newer, reviewToken: fresh.json().review.token })).status, 409)
  } finally { await board.close() }
})

test('L7 locked: a locked progress.md is one plain sentence saying nothing was changed, with no stack trace and no full path', { timeout: 90_000 }, async () => {
  for (const code of ['EBUSY', 'EAGAIN']) {
    for (const [lang, note] of [
      ['en', 'Another program has your progress file open; nothing was changed.'],
      ['zh-TW', '其他程式正在使用你的進度檔，沒有改動任何檔案。'],
      ['zh-CN', '其他程序正在使用你的进度文件，没有改动任何文件。'],
    ]) {
      const preload = questionFault(`const original = fs.readFileSync
fs.readFileSync = (file, ...args) => { if (file === path.join(__dirname, 'progress.md')) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: '${code}' }); return original(file, ...args) }`)
      for (const args of [[], ['--keys', 'q'], ['--chat']]) {
        const ran = chatRun(args, { lang, preload })
        assert.equal(ran.status, 1, ran.stderr)
        assert.equal(ran.stdout + ran.stderr, `${note}\n`)
        assert.equal(args.includes('--chat') ? ran.stderr : ran.stdout, '')
        assert.doesNotMatch(ran.stdout + ran.stderr, /\bat |may already be saved/)
        assert.ok(!`${ran.stdout}${ran.stderr}`.includes(ran.home), ran.stdout + ran.stderr)
      }
      const watched = chatRun(['--watch'], { lang, preload: preload + `
const write = process.stdout.write.bind(process.stdout)
process.stdout.write = (chunk, ...args) => { const result = write(chunk, ...args); if (String(chunk).includes(${JSON.stringify(note)})) process.exit(1); return result }
` })
      assert.equal(watched.status, 1, watched.stderr)
      assert.equal(watched.stderr, `${note}\n`)
      assert.equal(watched.stdout, `${note}\n`)
    }
    const faults = mkdtempSync(join(tmpdir(), 'board-locked-'))
    const preload = join(faults, 'fault.cjs')
    const lock = join(faults, 'locked')
    writeFileSync(lock, '')
    writeFileSync(preload, `const fs = require('node:fs')
const { basename } = require('node:path')
const original = fs.readFileSync
fs.readFileSync = (file, ...args) => { if (basename(String(file)) === 'progress.md' && fs.existsSync(${JSON.stringify(lock)})) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: '${code}' }); return original(file, ...args) }
require('node:module').syncBuiltinESMExports()
`)
    let board
    try {
      board = await page('', { NODE_OPTIONS: `--require ${JSON.stringify(preload)}` })
      const note = 'Another program has your progress file open; nothing was changed.'
      const seen = await board.call('GET', '/api/board')
      assert.equal(seen.status, 409, seen.body)
      assert.equal(seen.json().note, note)
      const opened = await board.call('POST', '/api/lan', { body: {} })
      if (opened.status === 200) {
        const lan = new URL(opened.json().url)
        const far = await fetchAt(lan.hostname, Number(lan.port), 'GET', '/api/board', { 'x-board-token': lan.searchParams.get('t') })
        assert.equal(far.status, 409, far.body)
        assert.equal(far.json().note, note)
      }
      rmSync(lock)
      const printed = spawnSync(process.execPath, [join(board.dir, 'agent-board.mjs'), '--print'], {
        env: { ...process.env, CLAUDE_PROGRESS_FILE: '', NODE_OPTIONS: `--require ${JSON.stringify(preload)}`, NO_COLOR: '1' },
        encoding: 'utf8', timeout: 5000,
      })
      assert.equal(printed.status, 0, printed.stderr)
      assert.ok(printed.stdout.includes('Fabrikam fellowship'), printed.stdout)
      assert.equal(printed.stderr, '')
      assert.equal((await board.call('GET', '/api/board')).status, 200)
    } finally {
      try { if (board) await board.close() } finally { rmSync(faults, { recursive: true, force: true }) }
    }
  }
})

test('a board the page cannot read is named there with that file and its error, rather than shown as offline, and a phone is told the file name only', { timeout: 30_000 }, async () => {
  // Every read of the journal fails, the way a file without read access would.
  const faults = mkdtempSync(join(tmpdir(), 'board-fault-'))
  const preload = join(faults, 'fault.cjs')
  writeFileSync(preload, `const fs = require('node:fs')
const { syncBuiltinESMExports } = require('node:module')
const original = fs.readFileSync
fs.readFileSync = (path, ...args) => { if (String(path).includes('-journal-')) throw Object.assign(new Error('injected read failure'), { code: 'EACCES' }); return original(path, ...args) }
syncBuiltinESMExports()
`)
  const board = await page('', { NODE_OPTIONS: `--require ${JSON.stringify(preload)}` })
  try {
    const seen = await board.call('GET', '/api/board')
    assert.equal(seen.status, 409, seen.body)
    assert.match(seen.json().note, /^Couldn't safely read or update .*-journal-.*\(it cannot be read\)/)
    // The page says that note, and "offline" only when the board sent none.
    const home = await board.call('GET', `/?t=${board.token}`, { headers: { 'x-board-token': '' } })
    const dom = await pageDom(home.body, null, { getBoard: async () => ({ ok: false, json: async () => seen.json() }) })
    assert.equal(dom.node('note').textContent, seen.json().note)
    assert.equal(dom.node('offline').textContent, '')
    assert.ok(dom.allButtons().some(button => !button.disabled))
    // A phone on the network is told the file's name, not the folder it is in, which names the
    // person's account.
    const opened = await board.call('POST', '/api/lan', { body: {} })
    if (opened.status === 200) {
      const lan = new URL(opened.json().url)
      const far = await fetchAt(lan.hostname, Number(lan.port), 'GET', '/api/board', { 'x-board-token': lan.searchParams.get('t') })
      assert.equal(far.status, 409, far.body)
      assert.match(far.json().note, /^Couldn't safely read or update “progress-journal-\d{4}-\d{2}\.md” \(it cannot be read\)/)
      assert.ok(!far.json().note.includes(board.dir), far.json().note)
    }
  } finally {
    await board.close()
    rmSync(faults, { recursive: true, force: true })
  }
})

test('a press on the page that cannot write its history is answered with that file and its error, and progress.md is left as it was', { timeout: 30_000 }, async () => {
  // Every write that would land on the journal fails, the way a failing disk would.
  const faults = mkdtempSync(join(tmpdir(), 'board-fault-'))
  const preload = join(faults, 'fault.cjs')
  writeFileSync(preload, `const fs = require('node:fs')
const { syncBuiltinESMExports } = require('node:module')
const original = fs.renameSync
fs.renameSync = (from, to) => { if (String(to).includes('-journal-')) throw Object.assign(new Error('injected rename failure'), { code: 'EIO' }); return original(from, to) }
syncBuiltinESMExports()
`)
  const board = await page('', { NODE_OPTIONS: `--require ${JSON.stringify(preload)}` })
  try {
    const { path, call, keyOf, rowOf } = board
    const before = readFileSync(path, 'utf8')
    const ticked = await call('POST', '/api/act', { body: { key: await keyOf('Fabrikam fellowship'), type: 'tick', text: 'Ask two referees', fp: (await rowOf('Fabrikam fellowship')).fp } })
    assert.equal(ticked.status, 409, ticked.body)
    const now = new Date()
    const journal = `progress-journal-${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}.md`
    assert.equal(ticked.json().note, EN.boardStorageFailed(EN.fileNamed(journal), EN.storageUnknown))
    assert.equal(readFileSync(path, 'utf8'), before)
    // The page runs on, with the step still there to tick again.
    assert.equal((await call('GET', '/api/board')).status, 200)
    assert.ok(await keyOf('Fabrikam fellowship'))
  } finally {
    await board.close()
    rmSync(faults, { recursive: true, force: true })
  }
})

test('a press that wrote its history before progress.md was locked says files may have changed, not that nothing was', { timeout: 30_000 }, async () => {
  // The tick writes the journal first. Then another program holds progress.md: the rename onto
  // it is refused, and every read of it after that is too. The journal is held from then on
  // as well, so the tick cannot take its line back (#248) and the history stays saved.
  const faults = mkdtempSync(join(tmpdir(), 'board-fault-'))
  const preload = join(faults, 'fault.cjs')
  writeFileSync(preload, `const fs = require('node:fs')
const { syncBuiltinESMExports } = require('node:module')
let isHeld = false
const isBoard = file => String(file).endsWith('progress.md')
const isJournal = file => /progress-journal-[0-9-]+[.]md$/.test(String(file))
const rename = fs.renameSync
const read = fs.readFileSync
fs.renameSync = (from, to) => {
  if (isBoard(to)) { isHeld = true; throw Object.assign(new Error('injected rename refusal'), { code: 'EPERM' }) }
  if (isHeld && isJournal(to)) throw Object.assign(new Error('injected journal refusal'), { code: 'EPERM' })
  return rename(from, to)
}
fs.readFileSync = (file, ...args) => { if (isHeld && isBoard(file)) throw Object.assign(new Error('injected busy read'), { code: 'EBUSY' }); return read(file, ...args) }
syncBuiltinESMExports()
`)
  const board = await page('', { NODE_OPTIONS: `--require ${JSON.stringify(preload)}` })
  try {
    const { call, keyOf, rowOf } = board
    const ticked = await call('POST', '/api/act', { body: { key: await keyOf('Fabrikam fellowship'), type: 'tick', text: 'Ask two referees', fp: (await rowOf('Fabrikam fellowship')).fp } })
    assert.equal(ticked.status, 409, ticked.body)
    assert.match(ticked.json().note, /^Couldn't safely read or update your progress file \(another program is using it\), and some changes may already be saved;/)
    assert.doesNotMatch(ticked.json().note, /nothing was changed/)
    // The page reads the board again right after every press, and that note replaces the press's.
    const refreshed = await call('GET', '/api/board')
    assert.equal(refreshed.status, 409, refreshed.body)
    assert.match(refreshed.json().note, /some changes may already be saved/)
    assert.doesNotMatch(refreshed.json().note, /nothing was changed/)
  } finally {
    await board.close()
    rmSync(faults, { recursive: true, force: true })
  }
})

test('a hide on the page that cannot replace the answered list is answered with that file and its error', { timeout: 30_000 }, async () => {
  const faults = mkdtempSync(join(tmpdir(), 'board-fault-'))
  const preload = join(faults, 'fault.cjs')
  writeFileSync(preload, `const fs = require('node:fs')
const { syncBuiltinESMExports } = require('node:module')
const original = fs.renameSync
fs.renameSync = (from, to) => { if (String(to).endsWith('progress-answered.json')) throw Object.assign(new Error('injected rename failure'), { code: 'EIO' }); return original(from, to) }
syncBuiltinESMExports()
`)
  const board = await page(`
## billing
<!-- auto session=d4e5f6a7 agent=codex state=waiting updated=RECENT -->
### Pick the invoice format
- [?] PDF or HTML?
<!-- /auto session=d4e5f6a7 -->
`, { NODE_OPTIONS: `--require ${JSON.stringify(preload)}` })
  try {
    const { call, dir } = board
    const ask = (await call('GET', '/api/board')).json().model.asks.find(one => one.agent === 'codex')
    const hid = await call('POST', '/api/act', { body: { key: ask.key, type: 'hide' } })
    assert.equal(hid.status, 409, hid.body)
    assert.equal(hid.json().note, EN.boardStorageFailed(EN.fileNamed('progress-answered.json'), EN.storageUnknown))
    assert.ok(!existsSync(join(dir, 'progress-answered.json')))
    assert.ok(!readdirSync(dir).some(name => name.endsWith('.board-tmp')))
    // The question is still asked on the page.
    assert.ok((await call('GET', '/api/board')).json().model.asks.some(one => one.key === ask.key))
  } finally {
    await board.close()
    rmSync(faults, { recursive: true, force: true })
  }
})

test('with explicit legacy opt-in a reply goes into a closed Grok session once, in its own folder, and the page waits for its answer before it closes', { timeout: 30_000 }, async () => {
  const board = await page('', {}, ['--allow-resume'])
  try {
    const { call, rowOf, rows } = board
    const { key, fp } = await rowOf('Pick the cache')
    assert.equal((await rows()).find(row => row.key === key)?.send, 'send')
    // A page drawn when another session held that line does not send into this one.
    const stale = await call('POST', '/api/act', { body: { key, type: 'send', text: 'Redis', session: 'c0ffee12', fp } })
    assert.equal(stale.status, 409)
    assert.ok(!existsSync(join(board.dir, 'grok-ran.json')))
    // The send is taken at once; the answer comes later, with the board.
    // A reply written under a question the task no longer asks does not go either.
    const reworded = await call('POST', '/api/act', { body: { key, type: 'send', text: 'Redis', session: 'b2c3d4e5', asked: 'Which port?', fp } })
    assert.equal(reworded.status, 409)
    assert.ok(!existsSync(join(board.dir, 'grok-ran.json')))
    const first = await call('POST', '/api/act', { body: { key, type: 'send', text: 'Redis', session: 'b2c3d4e5', asked: 'Redis or Memcached?', fp } })
    assert.equal(first.status, 202, first.body)
    assert.equal(first.json().note, 'Sent to Grok Build · Pick the cache; its reply shows here when it comes (it can take a few minutes).')
    assert.equal((await rows()).find(row => row.key === key)?.isSending, true)
    const second = await call('POST', '/api/act', { body: { key, type: 'send', text: 'Memcached', session: 'b2c3d4e5', asked: 'Redis or Memcached?', fp } })
    assert.equal(second.status, 409)
    assert.equal(second.json().note, 'Another message is on its way to this Grok Build session; send again once it replies.')
    // Closing now would cut the agent off halfway.
    const busy = await call('POST', '/api/close', { body: {} })
    assert.equal(busy.status, 409)
    assert.equal(busy.json().note, 'A message is still on its way to an agent; close the board once it replies.')
    let replies = []
    for (let tries = 0; replies.length === 0 && tries < 50; tries++) {
      await new Promise(done => setTimeout(done, 200))
      replies = (await call('GET', '/api/board')).json().replies
    }
    assert.equal(replies.length, 1, JSON.stringify(replies))
    assert.equal(replies[0].ok, true)
    assert.equal(replies[0].note, 'Sent. Reply: Redis it is; wiring it up now.')
    assert.equal((await rows()).find(row => row.key === key)?.isSending, false)
    const ran = JSON.parse(readFileSync(join(board.dir, 'grok-ran.json'), 'utf8'))
    assert.deepEqual(ran.args, ['-r', GROK_ID, '--single=About "Redis or Memcached?": Redis'])
    assert.equal(ran.cwd.toLowerCase(), join(board.dir, 'api-gateway').toLowerCase())
  } finally {
    await board.close()
  }
})

test('a press on the page still acts after a block above its card grows, so its lines moved (#1170)', { timeout: 30_000 }, async () => {
  const board = await page()
  try {
    const { call, path, rowOf } = board
    const row = await rowOf('Pick the cache')
    assert.equal(row.canArchive, true)
    // Another task is written above the card after the page drew it: every line below moves down.
    const grown = readFileSync(path, 'utf8').replace('## api-gateway\n', '## Notes\n### Read the logs\n- [ ] Open the file\n- [ ] Find the error\n\n## api-gateway\n')
    writeFileSync(path, grown)
    const archived = await call('POST', '/api/act', { body: { key: row.key, type: 'archive', text: '', session: row.session, fp: row.fp } })
    assert.equal(archived.status, 200, archived.body)
    assert.ok(!readFileSync(path, 'utf8').includes('b2c3d4e5'))
    assert.ok(readFileSync(path, 'utf8').includes('### Read the logs'))
  } finally {
    await board.close()
  }
})

test('a press on the page for a task whose block another session took under the same title is refused, and nothing is archived until the page draws the block that is there now', { timeout: 30_000 }, async () => {
  const board = await page()
  try {
    const { call, path, rowOf } = board
    const row = await rowOf('Pick the cache')
    assert.equal(row.canArchive, true)
    // Another Grok session replaces the block between the page's draw and the press.
    const swapped = readFileSync(path, 'utf8').replaceAll('b2c3d4e5', 'd4e5f6a7').replaceAll(GROK_ID, '22222222-2222-2222-2222-222222222222')
    writeFileSync(path, swapped)
    const press = fp => call('POST', '/api/act', { body: { key: row.key, type: 'archive', text: '', session: row.session, fp } })
    const refused = await press(row.fp)
    assert.equal(refused.status, 409, refused.body)
    assert.equal(refused.json().note, LINE_CHANGED)
    assert.equal(readFileSync(path, 'utf8'), swapped)
    // A page from before the fingerprint existed sends none: refused the same way.
    assert.equal((await press(undefined)).status, 409)
    assert.equal(readFileSync(path, 'utf8'), swapped)
    // Drawn again, the line has a fingerprint of its own, and the press archives that block.
    const now = await rowOf('Pick the cache')
    assert.notEqual(now.fp, row.fp)
    const archived = await press(now.fp)
    assert.equal(archived.status, 200, archived.body)
    assert.ok(!readFileSync(path, 'utf8').includes('d4e5f6a7'))
  } finally {
    await board.close()
  }
})

test('a tick on the page for a hand-kept question that was reworded since the page drew it is refused, and the reworded step stays open', { timeout: 30_000 }, async () => {
  const board = await page()
  try {
    const { call, path } = board
    const model = async () => (await call('GET', '/api/board')).json().model
    const ask = async () => (await model()).asks.find(one => one.project === 'Job search')
    const text = () => readFileSync(path, 'utf8')
    writeFileSync(path, text().replace('- [ ] Ask two referees', '- [?] Ask two referees'))
    const drawn = await ask()
    assert.equal(drawn.text, 'Ask two referees')
    const reworded = text().replace('- [?] Ask two referees', '- [?] Submit the replacement application')
    writeFileSync(path, reworded)
    // The press is what the page's Done button sends: the tick fingerprint and the step's line (#1204).
    const press = one => call('POST', '/api/act', { body: { key: drawn.key, type: 'tick', text: '', session: '', fp: one.tickFp, line: one.fileLine } })
    const refused = await press(drawn)
    assert.equal(refused.status, 409, refused.body)
    assert.equal(refused.json().note, LINE_CHANGED)
    assert.equal(text(), reworded)
    // Drawn again, the page ticks the step it now shows.
    const now = await ask()
    assert.equal(now.key, drawn.key)
    assert.notEqual(now.fp, drawn.fp)
    assert.equal((await press(now)).status, 200)
    assert.ok(text().includes('- [x] Submit the replacement application'))
  } finally {
    await board.close()
  }
})

test('a second press on the page for the first of two hand-kept tasks with the same words is refused once it is archived, and the second task stays', { timeout: 30_000 }, async () => {
  const board = await page(`\n## Home\n### Weekly review\n- [ ] Write notes\n\n### Weekly review\n- [x] Call Bob\n- [ ] Write notes\n`)
  try {
    const { call, path, rows } = board
    const twins = (await rows()).filter(row => row.title === 'Weekly review')
    assert.equal(twins.length, 2)
    const [first] = twins
    const press = () => call('POST', '/api/act', { body: { key: first.key, type: 'archive', text: '', session: '', fp: first.fp } })
    // A double click sends the same press twice, with what the page drew.
    const archived = await press()
    assert.equal(archived.status, 200, archived.body)
    assert.equal(readFileSync(path, 'utf8').split('### Weekly review').length - 1, 1)
    const afterFirst = readFileSync(path, 'utf8')
    const refused = await press()
    assert.equal(refused.status, 409, refused.body)
    assert.equal(refused.json().note, LINE_CHANGED)
    assert.equal(readFileSync(path, 'utf8'), afterFirst)
    assert.ok(afterFirst.includes('Call Bob'))
    // Drawn again, the task that is left has a fingerprint of its own.
    const left = (await rows()).find(row => row.title === 'Weekly review')
    assert.equal(left.key, first.key)
    assert.notEqual(left.fp, first.fp)
  } finally {
    await board.close()
  }
})

// The page draws from the model's `view` (what the server groups by agent). A model written by hand, with
// asks, groups and the shelves only, gets the same view the server would give it: every non-own item
// belongs to Claude Code unless it names an agent, and hand-kept items carry their writing AI if named.
const viewed = model => {
  if (!model || model.view) return model
  const agentOf = item => item.isOwn ? (item.agent ? String(item.agent).toLowerCase() : '') : String(item.agent || 'claude').toLowerCase()
  const ref = (kind, item, project) => ({ key: item.key, kind, agent: agentOf(item), project: project ?? item.project ?? '', repo: project ?? item.project ?? '', at: 0 })
  const asks = (model.asks ?? []).map(item => ({ item, ref: ref('question', item) }))
  const older = [...(model.reminder ?? []), ...(model.older ?? [])].map(item => ({ item, ref: ref('question', item) }))
  const open = (model.groups ?? []).flatMap(group => group.rows.map(item => ({ item, ref: ref('task', item, group.project) })))
  const stopped = [...(model.idle ?? []), ...(model.stopped ?? [])].map(item => ({ item, ref: ref('task', item) }))
  // Finished tasks (the model's `recent`) are the Done shelf; one with no key of its own gets one here.
  const recent = (model.recent ?? []).map((item, index) => ({ key: `recent:${index}`, ...item }))
  const finished = recent.map(item => ({ item, ref: ref('task', item) }))
  const bucket = (pick) => {
    const [cards, rows, shelf, back, done] = [asks, open, stopped, older, finished].map(list => list.filter(one => pick(one.item)).map(one => one.ref))
    return { counts: { open: rows.length, needs: cards.length, stopped: shelf.length, done: done.length, older: back.length }, cards, open: rows, stopped: shelf, done, older: back }
  }
  const ids = [...new Set([...asks, ...open, ...stopped, ...older, ...finished].map(one => agentOf(one.item)).filter(Boolean))]
  const agents = ids.map(id => ({ agent: id, name: id, icon: id, last: 0, isUnreadable: false, ...bucket(item => agentOf(item) === id) }))
  const all = bucket(() => true)
  const cards = asks.map(one => one.ref)
  return {
    ...model,
    recent,
    view: {
      now: 0, n: cards.length, questions: cards.length, stuck: 0, versions: { board: '0.0.0', package: null }, agents,
      // The server lists the cards whose answer is on its way (sent, or queued) and not refused or timed out (#1296).
      needs: { n: cards.length, questions: cards.length, stuck: 0, cards, older: older.map(one => one.ref), handled: asks.filter(one => one.item.isSending === true && !(one.item.receipt && (one.item.receipt.status === 'rejected' || one.item.receipt.status === 'uncertain' && one.item.receipt.hasAccepted !== true && /TIMEOUT/.test(one.item.receipt.error || '')))).map(one => one.ref.key) },
      working: [], all: { ...all, isHidden: agents.length < 2 }, projects: [],
    },
  }
}

// The page's own script run against a minimal DOM, to see what it keeps across a redraw and what
// it sends. `redraw` hands it the next board, as the page's next poll would get it.
// `width`: the window's width in pixels (the page folds and moves its sidebar by it); `storage`: a Map behind localStorage;
// `motion`: 'reduce' or 'full', what the person's system asks for (left out: the page never moves, as in the other tests).
// The stub now reads every static button with its attributes (#1163). The bulk tidy's confirm and
// cancel start disabled and wait for a preview, online or not, so the offline checks leave them out.
const WAITS_FOR_PREVIEW = ['tidy-confirm', 'tidy-cancel']
const pageDom = async (html, first, { post, confirm, messaging, copyAllowed = false, currentModel, currentBoard, getBoard, clipboard = false, readClipboard, width, storage, motion, now, notification, sessionStore, onReload, onFocus, hash = '' } = {}) => {
  const nodes = new Map()
  class Element {
    constructor(tag) {
      this.tag = tag
      this.childNodes = []
      this.attributes = {}
      this.events = {}
      this.value = ''
      this.text = ''
      this.style = {}
      this.textWrites = 0
    }
    set id(value) {
      this.attributes.id = value
      nodes.set(value, this)
    }
    get id() { return this.attributes.id ?? '' }
    get hidden() { return 'hidden' in this.attributes }
    set hidden(value) { if (value) this.attributes.hidden = ''; else delete this.attributes.hidden }
    get tagName() { return this.tag.toUpperCase() }
    set textContent(value) {
      this.textWrites += 1
      this.text = value
      this.childNodes = []
    }
    get textContent() {
      return this.text + this.childNodes.map(child => child.textContent).join('')
    }
    appendChild(child) {
      child.parentNode = this
      this.childNodes.push(child)
      return child
    }
    removeChild(child) {
      this.childNodes = this.childNodes.filter(one => one !== child)
    }
    insertAdjacentElement(position, child) {
      assert.equal(position, 'afterend')
      get('main').appendChild(child)
    }
    get firstChild() { return this.childNodes[0] ?? null }
    insertBefore(child, before) {
      child.parentNode = this
      const index = this.childNodes.indexOf(before)
      this.childNodes.splice(index < 0 ? this.childNodes.length : index, 0, child)
      return child
    }
    remove() {
      this.parentNode?.removeChild(this)
    }
    setAttribute(name, value) {
      this.attributes[name] = value
      if (name === 'id') nodes.set(value, this)
    }
    getAttribute(name) {
      return this.attributes[name] ?? null
    }
    addEventListener(name, run) {
      this.events[name] = run
    }
    querySelectorAll(selector = 'textarea[data-key]') {
      return this.childNodes.flatMap(child => {
        const isMatch = matches(child, selector)
        return [...(isMatch ? [child] : []), ...child.querySelectorAll(selector)]
      })
    }
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] ?? null
    }
    click() {
      if (this.disabled) return
      this.events.click?.({ target: this })
      if (this.tag === 'summary' && this.parentNode?.tag === 'details') {
        this.parentNode.open = !this.parentNode.open
        this.parentNode.events.toggle?.()
      }
    }
    focus() { document.activeElement = this }
    closest(selector) {
      for (let node = this; node; node = node.parentNode) if (matches(node, selector)) return node
      return null
    }
    blur() { if (document.activeElement === this) document.activeElement = null }
    scrollIntoView() { this.scrolled = true }
    setSelectionRange(start, end) {
      this.selectionStart = start
      this.selectionEnd = end
    }
    select() { this.isSelected = true }
    cloneNode() {
      const copy = new Element(this.tag)
      for (const [name, value] of Object.entries(this.attributes)) copy.setAttribute(name, value)
      return copy
    }
  }
  const get = id => {
    if (!nodes.has(id)) nodes.set(id, new Element(id))
    return nodes.get(id)
  }
  get('words').textContent = html.match(/<script[^>]*id="words"[^>]*>([\s\S]*?)<\/script>/)[1]
  // The logo, the icons and the tab icon the server wrote (#1262): a node for each, with its attributes, so the page can paint the light.
  // The first run's mark waits in a <template>, which the page does not search.
  for (const [index, found] of [...html.replace(/<template\b[\s\S]*?<\/template>/g, '').matchAll(/<(svg|link)\b([^>]*)>/g)].entries()) {
    const attrs = Object.fromEntries([...found[2].matchAll(/([\w-]+)="([^"]*)"/g)].map(one => [one[1], one[2]]))
    if (found[1] === 'svg' ? !/\bab-(?:logo|icon)\b/.test(attrs.class ?? '') : attrs.rel !== 'icon') continue
    const node = get(found[1] + '-' + index)
    node.tag = found[1]
    for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value)
  }
  get('.pfoot').appendChild(get('close'))
  for (const id of ['close']) get(id).tag = 'button'
  const matches = (node, selector) => {
    if (selector.includes(',')) return selector.split(',').some(one => matches(node, one.trim()))
    if (selector === 'button') return node.tag === 'button'
    if (selector === 'button:not([data-local])') return node.tag === 'button' && node.getAttribute('data-local') === null
    if (selector === 'button[data-static]') return node.tag === 'button' && node.getAttribute('data-static') !== null
    if (/^\.ab-(?:logo|icon)$/.test(selector)) return String(node.getAttribute('class') ?? '').split(' ').includes(selector.slice(1))
    const tag = selector.match(/^[a-z]+/)?.[0]
    const attrs = [...selector.matchAll(/\[([^=\]]+)(?:=["']?([^\]"']+)["']?)?\]/g)]
    if (tag && node.tag !== tag) return false
    if (attrs.length) return attrs.every(([, name, value]) => node.getAttribute(name) !== null && (value === undefined || node.getAttribute(name) === value))
    if (tag) return true
    return selector === 'textarea[data-key]' && node.tag === 'textarea' && node.getAttribute('data-key') !== null
  }
  for (const found of html.matchAll(/<button\b([^>]*)>/g)) {
    const id = found[1].match(/id="([^"]+)"/)?.[1]
    if (!id) continue
    get(id).tag = 'button'
    for (const attr of found[1].matchAll(/([\w-]+)(?:="([^"]*)")?/g)) get(id).setAttribute(attr[1], attr[2] ?? '')
  }
  const copied = []
  const copies = []
  const document = {
    getElementById: id => get(id),
    createElement: tag => new Element(tag),
    createTextNode: text => {
      const node = new Element('text')
      node.textContent = text
      return node
    },
    querySelector: selector => selector.startsWith('#') ? get(selector.slice(1)) : [...nodes.values()].flatMap(node => [...(matches(node, selector) ? [node] : []), ...node.querySelectorAll(selector)])[0] ?? get(selector),
    querySelectorAll: selector => [...nodes.values()].flatMap(node => [...(matches(node, selector) ? [node] : []), ...node.querySelectorAll(selector)]),
    activeElement: null,
    title: '',
    hidden: false,
    events: {},
    addEventListener(name, run) {
      const previous = this.events[name]
      this.events[name] = event => { previous?.(event); run(event) }
    },
    body: new Element('body'),
    execCommand: () => { copies.push(document.body.childNodes.find(node => node.tag === 'textarea')?.value); return copyAllowed },
  }
  // Parse the static Settings controls too, so tests exercise the rendered panel's real order.
  // Only the panel: the static controls after it (the bulk tidy, the footer) stay out, as before Settings.
  const settingsMarkup = html.match(/<div id="settings"[\s\S]*?<p id="settings-result"[^>]*><\/p><\/div><\/div>/)?.[0] ?? ''
  const parents = [document.body]
  for (const token of settingsMarkup.matchAll(/<\/?([a-z][\w-]*)\b([^>]*)>|([^<]+)/g)) {
    if (token[3]) { parents.at(-1).text += token[3]; continue }
    if (token[0].startsWith('</')) { parents.pop(); continue }
    const attrs = Object.fromEntries([...token[2].matchAll(/([\w-]+)(?:="([^"]*)")?/g)].map(one => [one[1], one[2] ?? '']))
    const node = attrs.id ? get(attrs.id) : new Element(token[1])
    node.tag = token[1]
    for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value)
    if ('hidden' in attrs) node.hidden = true
    parents.at(-1).appendChild(node)
    if (!token[0].endsWith('/>')) parents.push(node)
  }
  let model = viewed(first)
  let clockNow = now === undefined ? Date.now() : now
  let scheduled, pollMs
  const delays = []
  const timedOut = []
  // A send to a connected session that gets no answer is tried again every 2 s (#1843); a test fires the next try.
  const retries = []
  const windowEvents = {}
  const win = {
    confirm, isSecureContext: !!clipboard,
    focus: onFocus,
    location: { reload: onReload },
    ...(width === undefined ? {} : { innerWidth: width, addEventListener: (name, run) => { windowEvents[name] = run } }),
    ...(motion === undefined ? {} : { matchMedia: () => ({ matches: motion === 'reduce', addEventListener: () => {} }) }),
  }
  const requests = []
  // What each request carried besides its path and body, kept apart so `requests` keeps its shape.
  const sent = []
  const pending = new Set()
  const script = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map(found => found[1]).find(code => code.includes('(function ()'))
  runInNewContext(script, {
    document,
    location: { search: '?t=x', pathname: '/', hash },
    URLSearchParams,
    navigator: clipboard ? { clipboard: { writeText: async text => { copied.push(text) }, ...(readClipboard ? { readText: readClipboard } : {}) } } : {},
    window: win,
    ...(notification === undefined ? {} : { Notification: notification }),
    ...(sessionStore === undefined ? {} : { sessionStorage: { getItem: key => sessionStore.get(key), setItem: (key, value) => sessionStore.set(key, value), removeItem: key => sessionStore.delete(key) } }),
    ...(storage === undefined ? {} : { localStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => { storage.set(key, value) }, removeItem: key => { storage.delete(key) } } }),
    ...(motion === undefined ? {} : { requestAnimationFrame: run => { run(); return 1 } }),
    crypto: { randomUUID: () => `synthetic-offline-attempt-${requests.length}` },
    Date: { now: () => clockNow },
    setTimeout: (run, delay) => {
      delays.push(delay)
      // Identify the shipped refresh callback, independently of its delay or motion timers.
      if (run.name === 'refresh') { scheduled = run; pollMs = delay }
      // A press that gets no answer sets its own timer (#1830); a test fires it by name.
      if (run.name === 'actTimedOut') timedOut.push(run)
      if (run.name === 'retrySend') retries.push(run)
      return 1
    },
    clearTimeout: () => {},
    fetch: (target, options) => {
      const response = (async () => {
        if (target.startsWith('/api/board')) {
          if (!getBoard) return { ok: true, json: async () => ({ model: viewed(currentModel ? currentModel() : model), now: 1, messaging, ...currentBoard?.() }) }
          const answer = await getBoard(options)
          return { ...answer, json: async () => { const data = await answer.json(); return data.model ? { ...data, model: viewed(data.model) } : data } }
        }
        if (target === '/api/agents') return { ok: true, json: async () => ({ rows: [] }) }
        requests.push({ path: target, body: JSON.parse(options.body) })
        sent.push({ path: target, headers: options.headers, keepalive: options.keepalive })
        if (post) return post(requests.at(-1))
        return { ok: true, json: async () => ({ note: '' }) }
      })()
      pending.add(response)
      response.then(() => pending.delete(response), () => pending.delete(response))
      return response
    },
  }, { timeout: 1000 })
  const flush = () => new Promise(done => setImmediate(done))
  const settle = async () => {
    do {
      await Promise.allSettled([...pending])
      await new Promise(done => setImmediate(done))
    } while (pending.size)
  }
  await flush()
  const boardButtons = node => node.childNodes.flatMap(child => [...(child.tag === 'button' ? [child] : []), ...boardButtons(child)])
  // The buttons that only open or reveal something already drawn (the stopped-sessions line, Show all) are not card actions.
  const cardButtons = node => boardButtons(node).filter(button => button.getAttribute('data-nav') === null)
  return {
    buttons: () => cardButtons(get('board')),
    boxes: () => get('board').querySelectorAll(),
    send: () => boardButtons(get('board')).find(button => button.textContent === 'Send to Grok Build'),
    requests, copies,
    copied,
    allButtons: () => document.querySelectorAll('button'),
    query: selector => document.querySelectorAll(selector),
    node: get,
    element: tag => new Element(tag),
    paste: (text, target = document.body) => {
      let prevented = false
      document.events.paste?.({ target, clipboardData: { getData: type => { assert.equal(type, 'text/plain'); return text } }, preventDefault: () => { prevented = true } })
      return prevented
    },
    key: event => {
      const originalPrevent = event.preventDefault
      const dispatched = {
        ...event,
        defaultPrevented: Boolean(event.defaultPrevented),
        preventDefault() { this.defaultPrevented = true; originalPrevent?.call(this) },
      }
      document.events.keydown?.(dispatched)
      if (['Enter', ' '].includes(event.key) && document.activeElement?.tag === 'button') document.activeElement.click()
    },
    body: document.body,
    active: () => document.activeElement,
    title: () => document.title,
    delays,
    timePress: () => { timedOut.splice(0).forEach(run => run()) },
    retrySend: () => { retries.splice(0).forEach(run => run()) },
    get pollMs() { return pollMs },
    resize: next => { win.innerWidth = next; windowEvents.resize?.() },
    leave: event => windowEvents.pagehide?.(event),
    restore: persisted => windowEvents.pageshow?.({ persisted }),
    sent,
    setNow: value => { clockNow = value },
    pointer: (name, event) => document.events[name]?.(event),
    hideTab: () => { document.hidden = true; document.events.visibilitychange?.() },
    showTab: () => { document.hidden = false; document.events.visibilitychange?.() },
    flush,
    settle,
    redraw: async next => {
      model = viewed(next)
      scheduled()
      await flush()
    },
  }
}

const pageCard = button => {
  for (let node = button.parentNode; node; node = node.parentNode) if (node.getAttribute('data-card-key') !== null) return node
  assert.fail(`No card owns ${button.textContent}`)
}

const pageCardResults = (dom, key) => {
  const card = pressWalk(dom.node('board')).find(node => node.getAttribute('data-card-key') === key)
  assert.ok(card, `The pressed card ${key} must still own its result slot`)
  return pressWalk(card).filter(node => node.className?.includes('press-result'))
}

const pageHasCard = (model, key) => [
  ...model.asks, ...model.groups.flatMap(group => group.rows), ...model.hidden,
  ...model.idle, ...model.stopped, ...model.turns, ...(model.reminder ?? []), ...(model.older ?? []),
].some(item => item.key === key) || key === 'recent' && model.recent.length > 0

const pageLostResults = (dom, label) => {
  const card = dom.node('board').childNodes.find(node => node.tag === 'article' && node.childNodes.some(child => child.className === 'where' && child.textContent === label))
  assert.ok(card, `The removed card must leave a result labelled ${label}`)
  return pressWalk(card).filter(node => node.className?.includes('press-result'))
}

// The light in the logo is the board's status (#1262): the page sets one of four classes on the name and on each icon.
const LIGHT_CLASSES = ['is-idle', 'is-working', 'is-waiting', 'is-offline']
const lightsOf = dom => dom.query('.ab-logo,.ab-icon').map(node => String(node.getAttribute('class')).split(' ').filter(name => LIGHT_CLASSES.includes(name)).join(' '))
const lightHtml = () => run('en', ['--chat'], {}, FILE, `${BOARD_SCRIPT}\nprocess.stdout.write(servePage(STRINGS.en, 'synthetic'))\n`)
const quietBoard = { asks: [], groups: [], hidden: [], idle: [], stopped: [], turns: [], recent: [] }
const askedBoard = { ...quietBoard, asks: [{ key: 'ask-demo', task: 'Question card', project: 'Demo', text: 'Ship it, OK?', kind: 'confirm', chip: 'Confirm', answers: ['Yes', 'No'], canTick: true, canHide: true, command: 'echo demo', reopen: 'claude --resume synthetic-session', send: 'copy', fp: 'first' }] }
const busyBoard = (() => {
  const model = viewed({ ...quietBoard, groups: [{ project: 'Demo', rows: [{ key: 'row-demo', title: 'Task card', next: 'Next step', canArchive: true, steps: [], send: 'copy', fp: 'first' }] }] })
  return { ...model, view: { ...model.view, working: model.view.all.open } }
})()
const polling = (read, isDown = () => false) => async () => {
  if (isDown()) throw new Error('Synthetic connection refused')
  return { ok: true, json: async () => ({ model: read(), now: 1 }) }
}

test('the logo and the icons carry the board’s state as a class: idle, working, waiting, and offline when the page loses the board (#1262)', async () => {
  const html = lightHtml()
  let current = quietBoard
  let isDown = false
  const dom = await pageDom(html, quietBoard, { getBoard: polling(() => current, () => isDown) })
  await dom.settle()
  assert.deepEqual(lightsOf(dom), ['is-idle', 'is-idle', 'is-idle'], 'the name in the sidebar, the icon in the rail and the name in the narrow header: a quiet, connected board is idle')
  for (const [name, model, expected] of [['an agent is busy', busyBoard, 'is-working'], ['something needs the person', askedBoard, 'is-waiting'], ['the board is quiet again', quietBoard, 'is-idle']]) {
    current = model
    await dom.redraw(model)
    await dom.settle()
    assert.deepEqual(lightsOf(dom), [expected, expected, expected], name)
  }
  // Something that needs the person outranks work in progress.
  current = { ...busyBoard, view: { ...busyBoard.view, needs: { ...busyBoard.view.needs, n: 1 } } }
  await dom.redraw(current)
  await dom.settle()
  assert.deepEqual(lightsOf(dom), ['is-waiting', 'is-waiting', 'is-waiting'], 'a question outranks the work')
  isDown = true
  await dom.redraw(current)
  await dom.settle()
  assert.deepEqual(lightsOf(dom), ['is-offline', 'is-offline', 'is-offline'], 'the page lost the board')
  isDown = false
  current = quietBoard
  await dom.redraw(quietBoard)
  await dom.settle()
  assert.deepEqual(lightsOf(dom), ['is-idle', 'is-idle', 'is-idle'], 'the board is back')
  assert.ok(dom.query('.ab-icon').every(node => String(node.getAttribute('class')).split(' ').includes('ab-icon')), 'the picture keeps its own class while the state changes')
})

test('the tab icon turns to the needs-you icon while something needs the person, and back (#1262)', async () => {
  const html = lightHtml()
  const link = /<link rel="icon"[^>]*\bhref="([^"]+)" data-needs="([^"]+)"/.exec(html)
  assert.ok(link, 'the page names a calm icon and a needs-you icon')
  const [, calm, needs] = link
  assert.notEqual(calm, needs)
  let current = quietBoard
  const dom = await pageDom(html, quietBoard, { getBoard: polling(() => current) })
  await dom.settle()
  const tab = () => dom.query('link[rel="icon"]')[0].getAttribute('href')
  assert.equal(tab(), calm, 'calm to begin with')
  for (const [model, expected, name] of [[askedBoard, needs, 'a question is waiting'], [busyBoard, calm, 'only work is going on'], [askedBoard, needs, 'a question is waiting again'], [quietBoard, calm, 'all is answered']]) {
    current = model
    await dom.redraw(model)
    await dom.settle()
    assert.equal(tab(), expected, name)
  }
})

test('a page that stops, because a newer page took over or the board closed, greys its light and never keeps an amber tab (#1262)', async () => {
  const html = lightHtml()
  const calm = /<link rel="icon"[^>]*\bhref="([^"]+)"/.exec(html)?.[1]
  assert.ok(calm, 'the page names a calm tab icon')
  const tab = dom => dom.query('link[rel="icon"]')[0].getAttribute('href')
  const offline = ['is-offline', 'is-offline', 'is-offline']
  // A newer page takes over while a question waits: this one stops asking.
  let isMoved = false
  const moved = await pageDom(html, askedBoard, { getBoard: async () => ({ ok: true, json: async () => (isMoved ? { moved: true } : { model: askedBoard, now: 1 }) }) })
  await moved.settle()
  assert.deepEqual(lightsOf(moved), ['is-waiting', 'is-waiting', 'is-waiting'], 'the question waits')
  assert.notEqual(tab(moved), calm, 'the tab is amber while the question waits')
  isMoved = true
  await moved.redraw(askedBoard)
  await moved.settle()
  assert.deepEqual(lightsOf(moved), offline, 'the replaced page shows no live status')
  assert.equal(tab(moved), calm, 'the replaced page’s tab is calm again')
  // The person closes the board while a question waits.
  const closed = await pageDom(html, askedBoard, { getBoard: polling(() => askedBoard), post: async () => ({ ok: true, json: async () => ({ ok: true }) }) })
  await closed.settle()
  assert.notEqual(tab(closed), calm, 'the tab is amber before the board closes')
  closed.node('close').click()
  await closed.flush(); await closed.flush()
  assert.deepEqual(lightsOf(closed), offline, 'the closed board shows no live status')
  assert.equal(tab(closed), calm, 'the closed board’s tab is calm')
})

test('the first run drops its mark’s light into the corner once: a later empty board shows the mark at rest (#1262)', async () => {
  const html = lightHtml()
  const tag = /<template id="fresh-mark">(<svg[^>]*>)/.exec(html)?.[1] ?? ''
  assert.match(tag, /class="ab-icon is-idle is-arriving"/, 'the template holds the arriving icon')
  assert.match(tag, /width="44" height="44"/)
  let current = busyBoard
  const dom = await pageDom(html, busyBoard, { getBoard: polling(() => current) })
  await dom.settle()
  // The page clones the mark from the template's content, as a browser gives it.
  const mark = dom.element('svg')
  for (const [, name, value] of tag.matchAll(/([\w-]+)="([^"]*)"/g)) mark.setAttribute(name, value)
  dom.node('fresh-mark').content = { firstChild: mark }
  const freshMarks = () => [...new Set(dom.query('.ab-icon'))].filter(node => node.getAttribute('width') === '44')
  const isArriving = node => String(node.getAttribute('class')).split(' ').includes('is-arriving')
  assert.equal(freshMarks().length, 0, 'a board with work shows no first-run mark')
  for (const [round, expected] of [['the first empty board', true], ['a later empty board', false], ['another empty board', false]]) {
    current = quietBoard
    await dom.redraw(quietBoard)
    await dom.settle()
    const shown = freshMarks()
    assert.equal(shown.length, 1, round + ' shows one mark')
    assert.equal(isArriving(shown[0]), expected, round + (expected ? ' plays the drop' : ' shows the mark at rest'))
    current = busyBoard
    await dom.redraw(busyBoard)
    await dom.settle()
    assert.equal(freshMarks().length, 0, 'the mark goes with the empty board')
  }
  // Without the template the empty board still draws.
  dom.node('fresh-mark').content = null
  current = quietBoard
  await dom.redraw(quietBoard)
  await dom.settle()
  assert.equal(freshMarks().length, 0, 'no template, no mark, and no error')
})

test('the serve page and the terminal board answer every action with a visible line', async () => {
  const board = await page()
  try {
    const html = (await board.call('GET', `/?t=${board.token}`)).body
    const words = JSON.parse(html.match(/<script[^>]*id="words"[^>]*>([\s\S]*?)<\/script>/)[1])
    const model = {
      counts: { waiting: 1, active: 1, due: 0, today: 1 },
      asks: [{ key: 'ask-demo', task: 'Question card', project: 'Demo', text: 'Ship it, OK?', kind: 'confirm', chip: 'Confirm', answers: ['Yes', 'No'], canTick: true, canHide: true, command: 'echo demo', reopen: 'claude --resume synthetic-session', send: 'copy', fp: 'first' }],
      groups: [{ project: 'Demo', rows: [{ key: 'row-demo', title: 'Task card', next: 'Next step', canArchive: true, canConfirm: true, resume: 'claude --resume synthetic-session', steps: [], send: 'copy', hasCopyBox: true, fp: 'first' }] }],
      hidden: [{ key: 'hidden:demo', task: 'Hidden card', text: 'Hidden question', project: 'Demo' }],
      idle: [], stopped: [], turns: [], recent: [{ project: 'Demo', title: 'Finished card', when: 'Just now' }],
    }
    const first = await pageDom(html, model)
    const firstButtons = first.buttons()
    const labels = firstButtons.map(button => button.textContent)
    // A button inside a block that is not shown yet (the line after a copy, the box behind Write your own) is not pressed here.
    const isWaiting = node => { for (let one = node; one; one = one.parentNode) if (String(one.className ?? '').split(' ').includes('gone')) return true; return false }
    const shown = firstButtons.map(button => !isWaiting(button))
    for (const [index, label] of labels.entries()) {
      if (label === words.serveMore || String(firstButtons[index]?.className ?? '').split(' ').includes('q-toggle') || !shown[index]) continue
      const dom = await pageDom(html, model, { post: async () => { throw new Error('synthetic offline') } })
      dom.boxes().forEach(box => { box.value = 'A synthetic reply' })
      const button = dom.buttons()[index]
      const key = pageCard(button).getAttribute('data-card-key')
      if (button.className === 'answer-send') selectAnswer(pageCard(button), 'Yes')
      button.click()
      await dom.flush()
      await dom.flush()
      // An answer that copies has its own failure line; the other copies show the text in a box to copy from.
      const isInCard = (() => { for (let node = button; node; node = node.parentNode) if (node.tag === 'article') return true; return false })()
      const isAnswer = button.className === 'answer-send' || label === words.pgCopyAnswer && isInCard
      const isCopy = isAnswer || /Copy/.test(label)
      // Read the board again at once so the offline advice becomes the plain failure.
      if (!isCopy) await dom.redraw(model)
      const results = pageCardResults(dom, key).filter(node => node.textContent)
      assert.ok(results.length, `no result beside ${label}`)
      assert.ok(results.some(node => node.textContent.includes(isAnswer ? words.pgCopyFailed : isCopy ? words.boardCopyFailedBelow : words.pressFailed)), label)
      if (isCopy && !isAnswer) assert.ok(results.some(node => node.childNodes.some(child => child.tag === 'textarea' && child.isSelected)), label)
    }
    for (const response of [
      { ok: true, json: async () => ({ note: 'Saved here' }) },
      { ok: false, json: async () => ({ note: 'The row changed' }) },
      { ok: false, json: async () => ({}) },
      { ok: true, json: async () => { throw new Error('invalid JSON') } },
    ]) {
      const dom = await pageDom(html, model, { post: async () => response })
      dom.buttons().find(button => button.textContent === words.answeredHide).click()
      await dom.flush()
      await dom.flush()
      const expected = response.ok ? (await response.json().catch(() => ({}))).note || words.pressDone : (await response.json()).note || words.pressFailed
      assert.ok(pageCardResults(dom, 'ask-demo').some(node => node.textContent === expected))
    }
    for (const key of ['x', 'a', 'd', 'c', 'h', 'u', 'enter', 'i', 'l']) {
      const terminal = run('en', ['--keys', key])
      const lines = terminal.trimEnd().split('\n')
      const footer = lines.findIndex(line => /[↑↓]/.test(line))
      assert.ok(lines.some((line, index) => index !== footer && /nothing to change|Done:|Copied|copy it from here|Hidden:|Shown|Opened|Closed|Archived|Still running/.test(line)), `no press result for ${key}: ${terminal}`)
    }
  } finally { await board.close() }
})


// The terminal board's dark palette in 256 colours (hooks/palette.ts), as it paints notes.
const INK = { alert: '\u001b[38;5;167m', done: '\u001b[38;5;72m', muted: '\u001b[38;5;145m' }
const PRESS_HOSTS = ['claude', 'codex', 'antigravity', 'hermes', 'openclaw', 'grok', 'opencode', 'cursor']
const PRESS_KINDS = ['needs-you', 'live-ask', 'stopped', 'unknown-session', 'blocked', 'done', 'hidden', 'own-block', 'ended', 'hand-kept', 'retained', 'inbox']
const PRESS_CELLS = PRESS_HOSTS.flatMap(agent => ['own', 'other'].flatMap(source => PRESS_KINDS.map(kind => ({ agent, source, kind, title: `${kind} ${agent} ${source}` }))))
const PRESS_NOW = Date.parse('2026-10-17T09:00:00Z')
const pressWalk = node => [node, ...node.childNodes.flatMap(pressWalk)]
const selectAnswer = (card, answer) => {
  const nodes = pressWalk(card)
  const choice = nodes.find(node => node.className === 'choice' && node.textContent === answer)
  const send = nodes.find(node => node.className === 'answer-send')
  assert.ok(choice, `missing choice ${answer}`)
  assert.ok(send, 'missing answer send button')
  choice.click()
  return send
}

// Exercise the generated entry point's real actions without launching its interactive loop.
// Only the external clipboard and filesystem boundaries are replaced during an action.
const pressRuntime = async () => {
  const root = mkdtempSync(join(tmpdir(), 'board-press-matrix-'))
  const script = join(root, 'worker.mjs')
  const path = join(root, 'progress.md')
  const originalWrite = fs.writeFileSync
  const originalRead = fs.readFileSync
  const originalStat = fs.statSync
  const originalReadDir = fs.readdirSync
  const originalRename = fs.renameSync
  const originalUnlink = fs.unlinkSync
  const readCache = new Map()
  const originalSpawn = childProcess.spawnSync
  const gate = { failing: false, active: false }
  const copies = []
  const inside = file => typeof file === 'string' && resolve(file).startsWith(resolve(root) + sep)
  const write = (file, text) => { originalWrite(file, text); utimesSync(file, PRESS_NOW / 1000, PRESS_NOW / 1000) }
  try {
    const skipped = replaceEntryCall(BOARD_SCRIPT)
    assert.notEqual(skipped, BOARD_SCRIPT, 'the generated entry point must be disabled before import')
    const old = PRESS_NOW - 10 * 86400000
    const header = `globalThis.AGENT_BOARD = ${JSON.stringify({ path, lang: 'en' })}\nconst fixtureClock = { now: ${old} };\nconst Date = class extends globalThis.Date { constructor(...args) { super(...(args.length ? args : [fixtureClock.now])); } static now() { return fixtureClock.now; } };\n`
    write(script, `${header}${skipped}\nexport { view, pending, act, press, boardItems, boardKey, boardScreen, pinned, emptyBoardState, serveModel, serveAction, tidy, failureNote, s, fixtureClock, path, buildView, parseProgress, fit };\n`)
    const blocks = new Map()
    for (const [index, cell] of PRESS_CELLS.entries()) {
      if (cell.kind === 'inbox') continue
      const session = (index + 1).toString(16).padStart(8, '0')
      const state = cell.kind === 'done' ? 'done' : ['stopped', 'unknown-session', 'ended'].includes(cell.kind) ? 'ended' : 'waiting'
      const updated = new Date(cell.kind === 'retained' ? old : PRESS_NOW - 60000).toISOString()
      const step = ['needs-you', 'live-ask', 'hidden', 'retained'].includes(cell.kind) ? `- [?] ${cell.title}, OK?` : cell.kind === 'blocked' ? '- [!] A synthetic dependency' : cell.kind === 'done' ? '- [x] Finished step' : '- [ ] Next step'
      blocks.set(cell.title, cell.kind === 'hand-kept' ? `### ${cell.title}\n- [?] ${cell.title}, OK?\n` : `<!-- auto session=${session} agent=${cell.agent} state=${state} updated=${updated}${cell.kind === 'unknown-session' ? '' : ` resume=${session}`} -->\n### ${cell.title}\n${step}\n<!-- /auto session=${session} -->\n`)
    }
    write(path, '# Progress\n\n## Matrix\n' + PRESS_CELLS.filter(cell => cell.kind === 'retained').map(cell => blocks.get(cell.title)).join('\n'))
    const previous = globalThis.AGENT_BOARD
    const previousArgs = process.argv
    const previousProgress = process.env.CLAUDE_PROGRESS_FILE
    let runtime
    try {
      process.argv = [process.execPath, script, '--keys', 'q']
      delete process.env.CLAUDE_PROGRESS_FILE
      runtime = await import(pathToFileURL(script).href)
      assert.equal(resolve(runtime.path), resolve(path), 'matrix actions must use the temporary progress file')
    } finally {
      globalThis.AGENT_BOARD = previous; process.argv = previousArgs
      if (previousProgress === undefined) delete process.env.CLAUDE_PROGRESS_FILE
      else process.env.CLAUDE_PROGRESS_FILE = previousProgress
    }
    runtime.view()
    runtime.fixtureClock.now = PRESS_NOW
    write(path, '# Progress\n\n## Matrix\n' + PRESS_CELLS.filter(cell => cell.kind !== 'retained' && cell.kind !== 'inbox').map(cell => blocks.get(cell.title)).join('\n'))
    const inbox = join(root, 'progress-inbox')
    mkdirSync(inbox)
    for (const [index, cell] of PRESS_CELLS.entries()) if (cell.kind === 'inbox') {
      write(join(inbox, `${cell.agent}-turn-${PRESS_NOW / 1000}-${index}.json`), JSON.stringify({ session_id: `matrix-${cell.agent}-${cell.source}`, cwd: '/work/Matrix', last_assistant_message: `${cell.title}, OK?` }))
    }
    const preview = runtime.view()
    const hidden = preview.waiting.filter(ask => ask.task.startsWith('hidden ')).map(ask => ask.hideKey)
    assert.equal(hidden.length, 16)
    write(join(root, 'progress-answered.json'), JSON.stringify({ answered: hidden }))
    runtime.view()
    const baseline = new Map()
    const capture = directory => {
      for (const name of readdirSync(directory, { withFileTypes: true })) {
        const file = join(directory, name.name)
        if (file === script) continue
        if (name.isDirectory()) capture(file)
        else baseline.set(file, readFileSync(file))
      }
    }
    capture(root)
    const snapshots = new Map()
    const reset = cell => {
      gate.active = false
      copies.length = 0
      readCache.clear()
      let selected = snapshots.get(cell.title)
      if (selected === undefined) {
        selected = new Map()
        const ledger = JSON.parse(baseline.get(join(root, 'progress-questions.json')).toString())
        ledger.records = ledger.records.filter(record => JSON.stringify(record.source).includes(cell.title))
        const identities = new Set(ledger.records.map(record => record.id))
        for (const [file, bytes] of baseline) {
          if (file === path) selected.set(file, Buffer.from('# Progress\n\n## Matrix\n' + (['retained', 'inbox'].includes(cell.kind) ? '' : blocks.get(cell.title))))
          else if (file === join(root, 'progress-questions.json')) selected.set(file, Buffer.from(JSON.stringify(ledger)))
          else if (file === join(root, 'progress-answered.json')) selected.set(file, Buffer.from(JSON.stringify({ answered: JSON.parse(bytes.toString()).answered.filter(key => identities.has(key)) })))
          else if (bytes.toString().includes(cell.title)) selected.set(file, bytes)
        }
        snapshots.set(cell.title, selected)
      }
      const removeNew = directory => {
        for (const name of readdirSync(directory, { withFileTypes: true })) {
          const file = resolve(directory, name.name)
          assert.ok(file.startsWith(resolve(root) + sep))
          if (name.isDirectory()) { removeNew(file); if (readdirSync(file).length === 0) fs.rmdirSync(file) }
          else if (file !== script && !selected.has(file)) rmSync(file)
        }
      }
      removeNew(root)
      for (const [file, text] of selected) if (!existsSync(file) || !readFileSync(file).equals(text)) { mkdirSync(resolve(file, '..'), { recursive: true }); write(file, text) }
      readCache.clear()
      runtime.fixtureClock.now = PRESS_NOW
    }
    // Only this fixture writes these files. Repeated polls may reuse reads until a write,
    // rename or unlink, while every mutation still reaches the real filesystem.
    fs.readFileSync = (file, ...args) => {
      if (!inside(file)) return originalRead(file, ...args)
      const key = JSON.stringify([file, ...args])
      if (!readCache.has(key)) readCache.set(key, originalRead(file, ...args))
      const value = readCache.get(key)
      return Buffer.isBuffer(value) ? Buffer.from(value) : value
    }
    fs.statSync = (file, ...args) => {
      if (!inside(file)) return originalStat(file, ...args)
      const key = JSON.stringify(['stat', file, ...args])
      if (!readCache.has(key)) readCache.set(key, originalStat(file, ...args))
      return readCache.get(key)
    }
    fs.readdirSync = (file, ...args) => {
      if (!inside(file) && file !== root) return originalReadDir(file, ...args)
      const key = JSON.stringify(['directory', file, ...args])
      if (!readCache.has(key)) readCache.set(key, originalReadDir(file, ...args))
      return [...readCache.get(key)]
    }
    fs.renameSync = (...args) => { readCache.clear(); return originalRename(...args) }
    fs.unlinkSync = (...args) => { readCache.clear(); return originalUnlink(...args) }
    fs.writeFileSync = (file, ...args) => {
      readCache.clear()
      if (gate.active && gate.failing && inside(String(file))) throw Object.assign(new Error('synthetic write refusal'), { code: 'EACCES' })
      return originalWrite(file, ...args)
    }
    childProcess.spawnSync = (...args) => { copies.push(args.at(-1)?.input); return { status: gate.failing ? 1 : 0, stdout: '', stderr: '', signal: null, pid: 0, output: [] } }
    syncBuiltinESMExports()
    const fullView = runtime.view()
    // The real Recent shelf shows only three entries. Inventory each finished card with the
    // same pure view builder, so the complete host table is independent of that display cap.
    fullView.recent = PRESS_CELLS.filter(cell => cell.kind === 'done').flatMap(cell => runtime.buildView(runtime.parseProgress('# Progress\n\n## Matrix\n' + blocks.get(cell.title)), [], null, PRESS_NOW, 0, {}, runtime.s).recent)
    return {
      root, path, runtime, reset, copies, fullView, fullPending: runtime.pending(),
      enable: failing => { gate.failing = failing; gate.active = true },
      disable: () => { gate.active = false; process.exitCode = 0 },
      close: () => {
        gate.active = false
        fs.writeFileSync = originalWrite
        fs.readFileSync = originalRead
        fs.statSync = originalStat
        fs.readdirSync = originalReadDir
        fs.renameSync = originalRename
        fs.unlinkSync = originalUnlink
        childProcess.spawnSync = originalSpawn
        syncBuiltinESMExports()
        process.exitCode = 0
        assert.ok(resolve(root).startsWith(resolve(tmpdir()) + sep))
        // A held file on Windows refuses the delete; retry it the way the page fixture does (#991).
        rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
      },
    }
  } catch (error) {
    fs.writeFileSync = originalWrite
    fs.readFileSync = originalRead
    fs.statSync = originalStat
    fs.readdirSync = originalReadDir
    fs.renameSync = originalRename
    fs.unlinkSync = originalUnlink
    childProcess.spawnSync = originalSpawn
    syncBuiltinESMExports()
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    throw error
  }
}

const pressItemFor = (items, title) => items.find(item => item.type === 'ask' ? item.ask.task === title || item.ask.text.startsWith(title) : item.type === 'row' ? item.row.title === title : item.turn.text.startsWith(title))
const pressKeysFor = item => item.type === 'ask'
  ? ['enter', ...(item.ask.step === null ? [] : ['x']), ...(item.ask.hideKey === '' || item.ask.canHide === false ? [] : ['h']), ...((item.ask.command ?? item.ask.link) !== null || item.ask.reopen !== null ? ['c'] : []), ...(item.ask.kind === 'confirm' ? ['y', 'n'] : item.ask.options.map((_, index) => String(index + 1)))]
  : item.type === 'row' ? ['enter', ...(item.row.next === null ? [] : ['x']), ...(item.row.archive === null ? [] : ['a']), ...(item.row.confirm == null ? [] : ['d']), ...(item.row.resume === null ? [] : ['c'])] : ['enter']
const pressExpected = (runtime, action) => action.type === 'copy' ? runtime.s.copied
  : action.type === 'tick' ? runtime.s.boardTicked(action.ref.step)
    : action.type === 'archive' ? action.title.startsWith('hand-kept ') ? runtime.s.archivedKeptQuestions(action.title, 1) : runtime.s.archivedOne(action.title)
      : action.type === 'done' ? runtime.s.confirmedDone(action.title)
        : action.type === 'hide' ? runtime.s.boardHidden(action.text) : runtime.s.boardShown

const pressChanged = (fixture, action, context) => {
  const { runtime } = fixture
  if (action.type === 'copy') {
    assert.ok(fixture.copies.length > 0, `${context}: clipboard boundary was called`)
    assert.ok(fixture.copies.every(text => text === action.text), `${context}: exact text reached the clipboard`)
  } else if (action.type === 'hide') assert.ok(runtime.view().hidden.some(ask => ask.hideKey === action.key), context)
  else if (action.type === 'unhide') assert.equal(runtime.view().hidden.length, 0, context)
  else if (action.type === 'tick') assert.ok(readFileSync(fixture.path, 'utf8').includes(`- [x] ${action.ref.step}`), context)
  else if (action.type === 'done') {
    const text = readFileSync(fixture.path, 'utf8')
    assert.ok(text.includes(`### ${action.title}`) && text.includes('- [x] '), context)
    assert.ok(!/^- \[[ ?~!]\]/m.test(text), context)
  }
  else if (action.type === 'archive') {
    assert.ok(!readFileSync(fixture.path, 'utf8').includes(`### ${action.title}`), context)
    assert.ok(readdirSync(fixture.root).filter(name => name.includes('-archive-')).some(name => readFileSync(join(fixture.root, name), 'utf8').includes(action.title)), context)
  }
}

// Both modes run the same offered keys; refused writes pass through the generated
// storage-error conversion and the same status line as an interactive terminal press.
test('every terminal board key on every card kind from every agent answers with a visible line', async () => {
  const fixture = await pressRuntime()
  const { runtime } = fixture
  const started = performance.now()
  let actions = 0
  let expectedActions = 0
  let inventory = 0
  const groups = new Set()
  const seen = new Set()
  try {
    for (const cell of PRESS_CELLS) for (const failing of [false, true]) {
      let view = fixture.fullView, pending = fixture.fullPending
      let items = runtime.boardItems(view, pending, true, true)
      let item = pressItemFor(items, cell.title)
      seen.add(cell.title)
      if (cell.kind === 'done') {
        assert.ok(view.recent.some(row => row.title === cell.title), cell.title)
        assert.equal(item, undefined, `${cell.title}: finished cards offer no terminal row keys`)
        const unavailable = runtime.boardKey(runtime.emptyBoardState, 'x', [], runtime.s)
        assert.equal(unavailable.state.note, runtime.s.pressNothing)
        continue
      }
      const keys = cell.kind === 'hidden' ? ['u'] : pressKeysFor(item ?? assert.fail(`Missing runtime card ${cell.title}`))
      inventory += keys.length
      const group = JSON.stringify([cell.kind, cell.source, keys, item?.type === 'ask' ? item.ask.reopen !== null : item?.type === 'row' ? item.row.resume !== null : false, failing])
      if (groups.has(group)) continue
      groups.add(group)
      expectedActions += keys.length
      for (const key of keys) {
        fixture.reset(cell)
        view = runtime.view(); pending = runtime.pending(); items = runtime.boardItems(view, pending, true, true)
        item = pressItemFor(items, cell.title)
        const at = item === undefined ? 0 : items.indexOf(item)
        const state = runtime.pinned({ ...runtime.emptyBoardState, selected: at, isIdleOpen: true, isOlderOpen: true }, items)
        const offered = runtime.boardKey(state, key, items, runtime.s)
        fixture.enable(failing)
        const pressed = runtime.press(state, key)
        fixture.disable()
        const note = pressed.state.note
        const width = Math.max(160, note.length + 4)
        const screen = runtime.boardScreen(view, pending, pressed.state, runtime.s, { width, isColor: false })
        const context = `${cell.title} / ${key} / ${failing ? 'refused' : 'normal'}`
        const failedFile = offered.action?.type === 'hide' || offered.action?.type === 'unhide' ? 'progress-answered.json'
          : offered.action?.type === 'archive' ? 'progress-archive-2026-10.md' : 'progress-journal-2026-10.md'
        const expected = runtime.s.boardStorageFailed(runtime.s.fileNamed(failedFile), runtime.s.storageReadOnly)
        if (key === 'enter') assert.equal(note, runtime.s.pressOpened, context)
        else if (failing && offered.action?.type === 'copy') assert.equal(note, runtime.s.boardCopyFailed(offered.action.text), context)
        else if (failing) assert.equal(note, expected, context)
        else { assert.ok(offered.action, context); assert.equal(note, pressExpected(runtime, offered.action), context) }
        if (failing && offered.action !== null && offered.action.type !== 'copy') assert.ok(screen.replace(/\s+/gu, ' ').includes(expected.replace(/\s+/gu, ' ')), context)
        else if (failing && offered.action?.type === 'copy') {
          assert.ok(screen.includes(runtime.s.boardCopyFailed('').trim()), context)
          assert.ok(screen.includes(offered.action.text), `${context}: complete copy fallback`)
        } else assert.ok(screen.includes(note), context)
        if (pressed.state.result !== undefined) {
          const lines = screen.split('\n')
          const row = lines.findIndex(line => line.startsWith('› '))
          assert.ok(row >= 0, context)
          const expected = failing && offered.action?.type === 'copy' ? runtime.s.boardCopyFailed('') : note
          assert.equal(lines[row + 1].trim(), expected.trim(), `${context}: complete result directly under the pressed row`)
        }
        if (offered.action?.type === 'copy' || (!failing && offered.action !== null)) pressChanged(fixture, offered.action, context)
        actions += 1
      }
    }
    assert.deepEqual([...seen].sort(), PRESS_CELLS.map(cell => cell.title).sort())
    assert.equal(inventory, 1072, 'all host/source terminal controls remain covered by the pure inventory')
    assert.equal(actions, 196, 'distinct normal/refused terminal controls')
    assert.equal(actions, expectedActions, 'exact grouped normal/refused terminal action inventory')
    console.log(`terminal runtime matrix: ${seen.size} cells, ${groups.size} groups, ${actions} normal/refused key presses, ${((performance.now() - started) / 1000).toFixed(3)} s`)
  } finally { fixture.close() }
})

const pressPageCell = (model, cell) => {
  const ask = model.asks.filter(one => one.task === cell.title || one.text.startsWith(cell.title))
  const groups = model.groups.map(group => ({ ...group, rows: group.rows.filter(row => row.title === cell.title) })).filter(group => group.rows.length)
  const selected = { ...model, asks: ask, groups, idle: model.idle.filter(row => row.title === cell.title), stopped: model.stopped.filter(row => row.title === cell.title), hidden: model.hidden.filter(one => one.task === cell.title), reminder: model.reminder.filter(one => one.task === cell.title), older: model.older.filter(one => one.task === cell.title), turns: model.turns.filter(one => one.text.startsWith(cell.title)), recent: model.recent.filter(one => one.title === cell.title) }
  const count = ask.length + groups.length + selected.idle.length + selected.stopped.length + selected.hidden.length + selected.reminder.length + selected.older.length + selected.turns.length + selected.recent.length
  assert.ok(count > 0, `Missing page runtime card ${cell.title}`)
  const row = [...groups.flatMap(group => group.rows), ...selected.idle, ...selected.stopped][0]
  const askButtons = ask.reduce((total, one) => total + Number(one.canTick) + one.answers.length + Number(one.command !== null) + Number(one.reopen !== null) + Number(one.canHide) + Number(!one.canTick), 0)
  const rowButtons = [...groups.flatMap(group => group.rows), ...selected.idle, ...selected.stopped].reduce((total, one) => total + Number(one.next !== null) + Number(one.canArchive || one.archiveNote !== '') + Number(one.canConfirm) + Number(one.resume !== null) + Number(one.send === 'send' || one.send === 'connected' || one.hasCopyBox), 0)
  const expected = askButtons + rowButtons + selected.hidden.length + Number(selected.recent.length > 0)
  return { model: selected, expected, ask: ask[0], row }
}

test('every serve page action on every card kind from every agent answers with a visible line', async () => {
  const fixture = await pressRuntime()
  const { runtime } = fixture
  const board = await page()
  const started = performance.now()
  let actions = 0
  let expectedActions = 0
  let inventory = 0
  const groups = new Set()
  const seen = new Set()
  try {
    const html = (await board.call('GET', `/?t=${board.token}`)).body
    for (const cell of PRESS_CELLS) {
      const original = runtime.serveModel(fixture.fullView, fixture.fullPending, runtime.s)
      let projected = pressPageCell(original, cell)
      seen.add(cell.title)
      inventory += projected.expected * 2
      const group = JSON.stringify([cell.kind, cell.source, projected.expected, projected.ask && [projected.ask.kind, ['send', 'connected'].includes(projected.ask.send) ? projected.ask.send : 'copy', projected.ask.reopen !== null, projected.ask.canTick, projected.ask.canHide], projected.row && [['send', 'connected'].includes(projected.row.send) ? projected.row.send : 'copy', projected.row.resume !== null, projected.row.canArchive, projected.row.canConfirm]])
      if (groups.has(group)) continue
      groups.add(group)
      expectedActions += projected.expected * 2
      fixture.reset(cell)
      projected = pressPageCell(runtime.serveModel(runtime.view(), runtime.pending(), runtime.s), cell)
      for (const failing of [false, true]) for (let index = 0; index < projected.expected; index += 1) {
        fixture.reset(cell)
        let serverNote, serverExpected, actionType, isRefused = false
        let refreshed = projected.model
        const dom = await pageDom(html, projected.model, { currentModel: () => refreshed, copyAllowed: !failing, post: async request => {
          fixture.enable(failing)
          try {
            if (request.path === '/api/tidy') { serverNote = runtime.tidy(); serverExpected = runtime.s.tidyMoved(1); if (!failing) assert.equal(runtime.view().recent.length, 0, cell.title) }
            else {
              const items = runtime.boardItems(runtime.view(), runtime.pending(), true, true)
              const action = runtime.serveAction(items, request.body, runtime.s)
              actionType = action.type
              isRefused = action.type === 'refuse'
              serverNote = action.type === 'refuse' ? action.note : runtime.act(action)
              serverExpected = action.type === 'refuse' ? undefined : pressExpected(runtime, action)
              if (!failing && action.type !== 'refuse') pressChanged(fixture, action, cell.title)
            }
            return { ok: true, json: async () => ({ note: serverNote }) }
          } catch (error) {
            serverNote = runtime.failureNote(error)
            return { ok: false, json: async () => ({ note: serverNote }) }
          } finally { fixture.disable(); refreshed = runtime.serveModel(runtime.view(), runtime.pending(), runtime.s) }
        } })
        // Copy again lives inside .state and only appears once something was copied; it is not an offered action.
        const afterLine = [runtime.s.serveMore, runtime.s.pgCopyAgain]
        const actionButtons = dom.buttons().filter(button => !afterLine.includes(button.textContent) && !String(button.className ?? '').split(' ').includes('q-toggle')).flatMap(button =>
          button.className === 'answer-send'
            ? pressWalk(pageCard(button)).filter(node => node.className === 'choice').map(choice => ({ button, choice }))
            : [{ button, choice: null }],
        )
        assert.equal(actionButtons.length, projected.expected, `${cell.title}: exact offered button set`)
        dom.boxes().forEach(box => { box.value = 'Synthetic reply' })
        const { button, choice } = actionButtons[index] ?? {}
        assert.ok(button, `${cell.title}: button ${index}`)
        if (choice) choice.click()
        button.click()
        await dom.flush(); await dom.flush()
        const key = pageCard(button).getAttribute('data-card-key')
        const card = [...projected.model.asks, ...projected.model.groups.flatMap(group => group.rows), ...projected.model.hidden, ...projected.model.idle, ...projected.model.stopped, ...projected.model.turns].find(one => one.key === key)
        const label = key === 'recent' ? runtime.s.pgDone : card?.task || card?.title || card?.project
        assert.notEqual(label, undefined, `${cell.title}: the original card has a label`)
        const results = pageHasCard(refreshed, key) ? pageCardResults(dom, key) : pageLostResults(dom, label)
        const context = `${cell.title} / ${choice?.textContent ?? button.textContent} / ${failing ? 'refused' : 'normal'}`
        if (serverNote !== undefined) {
          const result = results.find(node => node.text === serverNote)
          assert.ok(result, `${context}: the complete result line stays beside its card`)
          // The hide result now carries an undo action, separate from its exact message.
          const canRestore = actionType === 'hide' && !failing && !isRefused
          assert.equal(result.textContent, serverNote + (canRestore ? runtime.s.showAgain : ''), context)
          assert.deepEqual(pressWalk(result).filter(node => node.tag === 'button').map(node => node.textContent), canRestore ? [runtime.s.showAgain] : [], `${context}: only a successful hide offers restore`)
          // A running task keeps its Archive button; the board refuses it and says why.
          if (isRefused) assert.equal(serverNote, runtime.s.archiveLive, context)
          else if (failing) assert.ok(serverNote.includes(runtime.s.storageReadOnly), context)
          else { assert.ok(serverExpected, context); assert.equal(serverNote, serverExpected, context) }
        } else {
          // An answer copied from a card has its own failure line and, on success, the card's line about where to paste.
          const isInCard = (() => { for (let node = button; node; node = node.parentNode) if (node.tag === 'article') return true; return false })()
          const isAnswer = !!choice || button.textContent === runtime.s.pgCopyAnswer && isInCard
          const expected = failing ? isAnswer ? runtime.s.pgCopyFailed : runtime.s.boardCopyFailedBelow : runtime.s.copied
          if (isAnswer && !failing) assert.ok(!results.some(node => node.textContent), `${context}: the card says where to paste, not a result line`)
          else assert.ok(results.some(node => node.textContent === expected), context)
          {
            const text = button.textContent === runtime.s.serveCopyResume ? projected.ask?.reopen ?? projected.row?.resume
              : button.textContent === runtime.s.serveCopyCommand ? projected.ask?.command : button.textContent === runtime.s.pgCopyAnswer ? 'Synthetic reply'
                : choice ? choice.textContent : button.textContent
            assert.deepEqual(dom.copies, [text], `${context}: exact text reached the clipboard`)
            if (failing && !isAnswer) assert.ok(results.some(node => node.childNodes.some(child => child.tag === 'textarea' && child.value === text && child.isSelected)), context)
          }
        }
        actions += 1
      }
      if (projected.expected === 0) {
        const dom = await pageDom(html, projected.model)
        assert.equal(dom.buttons().filter(button => ![runtime.s.pgCopyAgain].includes(button.textContent)).length, 0, `${cell.title}: the retained shelf is explicitly read-only`)
      }
    }
    assert.deepEqual([...seen].sort(), PRESS_CELLS.map(cell => cell.title).sort())
    assert.equal(inventory, 1052, 'all host/source page controls remain covered by the pure inventory (a running task offers Archive, which the board refuses)')
    assert.equal(actions, 228, 'distinct normal/refused page controls')
    assert.equal(actions, expectedActions, 'exact grouped normal/refused page action inventory')
    console.log(`page runtime matrix: ${seen.size} cells, ${groups.size} groups, ${actions} normal/refused button presses, ${((performance.now() - started) / 1000).toFixed(3)} s`)
  } finally { await board.close(); fixture.close() }
})

test('a press on the terminal board shows its result under the pressed card', async () => {
  const fixture = await pressRuntime()
  const { runtime } = fixture
  try {
    const source = '## Demo\n### First card\n- [ ] First step\n### Second card\n- [ ] Second step\n'
    const view = runtime.buildView(runtime.parseProgress(source), [], null, PRESS_NOW, 0, {}, runtime.s)
    const items = runtime.boardItems(view, [])
    const state = runtime.pinned(runtime.emptyBoardState, items)
    const pressed = runtime.boardKey(state, 'x', items, runtime.s)
    const result = { ...pressed.state, note: runtime.s.boardTicked('First step') }
    const draw = (shown, saved = result) => runtime.boardScreen(shown, [], saved, runtime.s, { width: 160, isColor: false })
    const lines = draw(view).split('\n')
    const row = lines.findIndex(line => line.includes('First card'))
    assert.equal(lines[row + 1].trim(), result.note)
    assert.ok(row + 1 < lines.findIndex(line => line.includes('Second card')))
    assert.equal(draw(view, runtime.pinned(result, items)), draw(view), 'an unchanged redraw keeps the result')
    const unrelated = runtime.buildView(runtime.parseProgress(source.replace('Second step', 'New second step')), [], null, PRESS_NOW, 0, {}, runtime.s)
    assert.ok(draw(unrelated, runtime.pinned(result, runtime.boardItems(unrelated, []))).includes(result.note))
    const changed = runtime.buildView(runtime.parseProgress(source.replace('First step', 'New first step')), [], null, PRESS_NOW, 0, {}, runtime.s)
    assert.ok(!draw(changed, runtime.pinned(result, runtime.boardItems(changed, []))).includes(result.note))
    assert.ok(!draw(view, runtime.boardKey(result, 'down', items, runtime.s).state).includes(result.note), 'the next press clears the result')
    const noCard = runtime.boardKey(result, 'o', items, runtime.s).state
    const footer = draw(view, { ...noCard, note: 'Page opened' }).trimEnd().split('\n')
    assert.equal(footer.at(-1), 'Page opened')
    assert.match(footer.at(-2), /[↑↓]/)
  } finally { fixture.close() }
})

// A virus scanner or indexer can hold the ledger for a moment on Windows (#696), and the
// rename onto it is refused until the hold lifts. This holds the ledger open the way a
// scanner does — readable, but not renameable — and the press still lands. The rename
// count proves the hold was in the rename's way: a rename that lands on the first try
// means the hold was never there, and the test proved nothing.
test('a press whose ledger is held open for a moment still lands on Windows', { skip: process.platform !== 'win32' && 'Windows file holds only', timeout: 60_000 }, async () => {
  const fixture = await pressRuntime()
  const { runtime } = fixture
  const ledger = join(fixture.root, 'progress-questions.json')
  const marker = join(fixture.root, 'ledger-held')
  const powershell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const quote = text => `'${text.replaceAll("'", "''")}'`
  let holder = null
  try {
    // A hand-kept question, ticked: the tick answers it, so the next view rewrites the
    // ledger, which is the rename the hold must meet.
    let found = null
    for (const cell of PRESS_CELLS.filter(one => one.kind === 'hand-kept')) {
      fixture.reset(cell)
      const view = runtime.view()
      const items = runtime.boardItems(view, runtime.pending(), true, true)
      const item = pressItemFor(items, cell.title)
      if (item === undefined) continue
      if (!pressKeysFor(item).includes('x')) continue
      found = { cell, items, item }
      break
    }
    assert.ok(found, 'a tickable hand-kept question is offered')
    const { items, item } = found
    const at = items.indexOf(item)
    const state = runtime.pinned({ ...runtime.emptyBoardState, selected: at, isIdleOpen: true, isOlderOpen: true }, items)
    const offered = runtime.boardKey(state, 'x', items, runtime.s)
    assert.equal(offered.action?.type, 'tick')
    // Count the ledger renames from here: the search above may already have rewritten
    // it, and only the renames under the hold prove anything.
    let ledgerRenames = 0
    const patchedRename = fs.renameSync
    fs.renameSync = (from, to, ...rest) => {
      if (resolve(String(to)) === resolve(ledger)) ledgerRenames += 1
      return patchedRename(from, to, ...rest)
    }
    syncBuiltinESMExports()
    // Readable, but not renameable, for 500 ms: inside the waits the rename allows, and
    // long past the three tight retries that used to meet the hold.
    let holderErr = ''
    holder = spawn(powershell, ['-NoProfile', '-NonInteractive', '-Command',
      `$fs = [System.IO.File]::Open(${quote(ledger)}, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::Read); [System.IO.File]::WriteAllText(${quote(marker)}, 'held'); Start-Sleep -Milliseconds 500; $fs.Close()`],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    holder.stderr.on('data', chunk => { holderErr += chunk })
    for (let tries = 0; !existsSync(marker) && tries < 300; tries++) await delay(100)
    assert.ok(existsSync(marker), `the holder never took hold: ${holderErr}`)
    const pressed = runtime.press(state, 'x')
    assert.equal(pressed.state.note, pressExpected(runtime, offered.action), 'the tick lands while the ledger is held')
    runtime.view()
    pressChanged(fixture, offered.action, 'held ledger tick')
    assert.ok(ledgerRenames >= 2, `the hold was in the rename's way: ${ledgerRenames} ledger renames`)
    const exited = holder.exitCode !== null ? Promise.resolve() : new Promise(resolve => holder.once('exit', resolve))
    await Promise.race([exited, delay(10_000)])
    assert.ok(holder.exitCode !== null, 'the holder is still running')
  } finally {
    if (holder !== null && holder.exitCode === null) holder.kill()
    fixture.close()
  }
})

test('a long press result under a card wraps to the width instead of being cut', async () => {
  const fixture = await pressRuntime()
  const { runtime } = fixture
  try {
    const source = '## Demo\n### First card\n- [ ] First step\n### Second card\n- [ ] Second step\n'
    const view = runtime.buildView(runtime.parseProgress(source), [], null, PRESS_NOW, 0, {}, runtime.s)
    const items = runtime.boardItems(view, [])
    const pressed = runtime.boardKey(runtime.pinned(runtime.emptyBoardState, items), 'x', items, runtime.s)
    const note = 'The progress file could not be saved because another program is holding it open; close that program and try this step again.'
    const state = { ...pressed.state, note, tone: 'alert' }
    const width = 40
    const lines = runtime.boardScreen(view, [], state, runtime.s, { width, isColor: false }).split('\n')
    const first = lines.findIndex(line => line.includes('First card'))
    const second = lines.findIndex(line => line.includes('Second card'))
    const last = lines.findIndex((_, index) => index > first && lines.slice(first + 1, index + 1).map(line => line.trim()).join(' ') === note)
    assert.ok(first >= 0 && last > first && last < second, lines.join('\n'))
    const wrapped = lines.slice(first + 1, last + 1)
    assert.ok(wrapped.length > 1)
    assert.equal(wrapped.map(line => line.trim()).join(' '), note)
    assert.ok(wrapped.every(line => line.startsWith('    ')))
    assert.ok(wrapped.every(line => [...line].length <= width), lines.join('\n'))
    const colored = runtime.boardScreen(view, [], state, runtime.s, { width, isColor: true })
    for (const line of wrapped) assert.ok(colored.includes(`    ${INK.alert}${line.trim()}\u001b[0m`))
  } finally { fixture.close() }
})

test("a background reply's result on the page appears next to its card", { timeout: 30_000 }, async () => {
  for (const agent of ['grok', 'codex']) for (const isFailing of [false, true]) {
    const extra = agent === 'codex' ? `\n## Demo\n<!-- auto session=d4e5f6a7 agent=codex state=ended updated=RECENT resume=00000000-1111-2222-3333-444444444444 dir=${encodeURIComponent(tmpdir())} -->\n### Codex card\n- [?] Keep it, OK?\n<!-- /auto session=d4e5f6a7 -->\n` : ''
    const board = await page(extra, {}, ['--allow-resume'])
    try {
      if (isFailing) writeFileSync(join(board.dir, 'grok-stand-in.mjs'), "process.stderr.write('synthetic resume refusal'); process.exit(1)\n")
      const html = (await board.call('GET', `/?t=${board.token}`)).body
      let snapshot = (await board.call('GET', '/api/board')).json()
      // A stopped session's question waits with its task (#185), so the reply goes from that row's box.
      const ask = snapshot.model.stopped.find(row => row.title === (agent === 'grok' ? 'Pick the cache' : 'Codex card'))
      assert.equal(ask?.send, 'send', agent)
      const dom = await pageDom(html, snapshot.model, {
        currentBoard: () => snapshot,
        post: async request => {
          const response = await board.call('POST', request.path, { body: request.body })
          return { ok: response.status < 400, json: async () => response.json() }
        },
      })
      const box = dom.boxes().find(node => node.getAttribute('data-key').startsWith(`${ask.key}\u0001`))
      assert.ok(box, agent)
      box.value = 'Synthetic reply'
      const send = dom.buttons().find(button => button.textContent === `Send to ${EN.agentNames[agent]}` && pageCard(button).getAttribute('data-card-key') === ask.key)
      assert.ok(send, agent)
      send.click()
      await dom.flush(); await dom.flush()
      for (let tries = 0; tries < 50; tries += 1) {
        snapshot = (await board.call('GET', '/api/board')).json()
        if (snapshot.replies.length) break
        await pause(100)
      }
      const reply = snapshot.replies.find(one => one.key === ask.key)
      assert.ok(reply, `${agent}: the server keeps the pressed card key`)
      assert.equal(reply.ok, !isFailing)
      await dom.redraw(snapshot.model)
      // A failure carries Send again and Copy message under its line.
      const shows = node => node.textContent.startsWith(reply.note)
      assert.ok(pageCardResults(dom, ask.key).some(shows), `${agent}: result inside its own card`)
      if (isFailing) assert.ok(pageCardResults(dom, ask.key).some(node => pressWalk(node).filter(one => one.tag === 'button').map(one => one.textContent).join('|') === `${EN.serveRetry}|${EN.serveCopyMessage}`), `${agent}: Send again and Copy message`)
      assert.equal(dom.node('note').textContent, '')
      await dom.redraw({ ...snapshot.model, counts: { ...snapshot.model.counts, active: 9 } })
      assert.ok(pageCardResults(dom, ask.key).some(shows))
    } finally { await board.close() }
  }
})

test('a refused close on the page says why next to the close button', async () => {
  const board = await page()
  try {
    const html = (await board.call('GET', `/?t=${board.token}`)).body
    const words = JSON.parse(html.match(/<script[^>]*id="words"[^>]*>([\s\S]*?)<\/script>/)[1])
    const model = (await board.call('GET', '/api/board')).json().model
    for (const isOffline of [false, true]) {
      const dom = await pageDom(html, model, { post: async () => {
        if (isOffline) throw new Error('synthetic network refusal')
        return { ok: false, json: async () => ({ note: words.serveCloseBusy || 'A message is still on its way to an agent; close the board once it replies.' }) }
      } })
      dom.node('close').click()
      await dom.flush(); await dom.flush()
      const expected = isOffline ? words.serveOffline : 'A message is still on its way to an agent; close the board once it replies.'
      const footer = dom.node('.pfoot')
      const closeAt = footer.childNodes.indexOf(dom.node('close'))
      assert.ok(closeAt >= 0)
      assert.equal(footer.childNodes[closeAt + 1].textContent, expected)
      // A refusal is a failure: it is announced as an alert.
      assert.equal(footer.childNodes[closeAt + 1].getAttribute('role'), 'alert')
      assert.equal(dom.node('note').textContent, '')
      assert.ok(!dom.node('board').textContent.includes(expected))
      await dom.redraw({ ...model, counts: { ...model.counts, active: 9 } })
      // Once the server answers again, the offline advice gives way to a plain failure.
      assert.equal(footer.childNodes[closeAt + 1].textContent, isOffline ? words.pressFailed : expected)
      assert.equal(dom.node('offline').textContent, '')
    }
  } finally { await board.close() }
})

test('unexpected server read and action errors return a reason and log their stacks', async () => {
  const source = BOARD_SCRIPT
    .replace(/\n( +)view: freshView,/, '\n$1view: () => { throw new TypeError("synthetic server read failure") },')
    .replace(/\n( +)tidy,\n( +)paste,/, '\n$1tidy: () => { throw new TypeError("synthetic server action failure") },\n$2paste,')
    .replace('clean: cleanUp,', 'clean: () => { throw new TypeError("synthetic server clean failure") },')
  assert.ok(source.includes('synthetic server read failure') && source.includes('synthetic server action failure') && source.includes('synthetic server clean failure'))
  const board = await page('', {}, [], undefined, source)
  try {
    for (const [method, route, body, reason] of [['GET', '/api/board', undefined, 'read'], ['POST', '/api/tidy', {}, 'action'], ['POST', '/api/clean', {}, 'clean']]) {
      const response = await board.call(method, route, { body })
      assert.equal(response.status, 500)
      assert.equal(response.json().note, 'Could not complete this action. Please try again.')
      await new Promise(done => setImmediate(done))
      assert.ok(board.stderr().includes(`TypeError: synthetic server ${reason} failure`))
      assert.match(board.stderr(), /\n\s+at /)
    }
  } finally { await board.close() }
})

test('the board script prints an unexpected error instead of exiting silently', () => {
  const dir = mkdtempSync(join(tmpdir(), 'board-unexpected-'))
  try {
    const path = join(dir, 'progress.md')
    const script = join(dir, 'agent-board.mjs')
    writeFileSync(path, FILE)
    const broken = replaceEntryCall(BOARD_SCRIPT, "throw new TypeError('synthetic unexpected failure');")
    assert.notEqual(broken, BOARD_SCRIPT)
    writeFileSync(script, `globalThis.AGENT_BOARD = ${JSON.stringify({ path, lang: 'en' })}\n${broken}`)
    const ran = spawnSync(process.execPath, [script], { encoding: 'utf8', env: { ...process.env, CLAUDE_PROGRESS_FILE: '', NO_COLOR: '1' } })
    assert.equal(ran.status, 1)
    assert.match(ran.stderr, /TypeError: synthetic unexpected failure/)
    assert.match(ran.stderr, /\n\s+at /)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("a refusal caused by another agent's change stays next to the page card after the redraw", async () => {
  const board = await page()
  try {
    const html = (await board.call('GET', `/?t=${board.token}`)).body
    const words = JSON.parse(html.match(/<script[^>]*id="words"[^>]*>([\s\S]*?)<\/script>/)[1])
    const base = { counts: { waiting: 1, active: 0, due: 0, today: 0 }, groups: [], hidden: [], idle: [], stopped: [], turns: [], recent: [] }
    const ask = { key: 'ask-race', task: 'Race card', project: 'Demo', text: 'Ship it, OK?', kind: 'confirm', chip: 'Confirm', answers: [], canTick: false, canHide: true, command: null, reopen: null, link: null, send: 'copy', fp: 'before' }
    const dom = await pageDom(html, { ...base, asks: [ask] }, { post: async () => ({ ok: false, json: async () => ({ note: 'That line just changed' }) }) })
    const hide = dom.buttons().find(button => button.textContent === words.answeredHide)
    assert.ok(hide)
    hide.click()
    await dom.flush()
    await dom.flush()
    await dom.redraw({ ...base, asks: [{ ...ask, fp: 'after' }] })
    const results = pageCardResults(dom, ask.key).filter(node => node.textContent !== '')
    assert.deepEqual(results.map(node => node.textContent), ['That line just changed'])
  } finally { await board.close() }
})

test('the page line for questions in stopped sessions opens the Older shelf, and Show all draws the rest without the server', async () => {
  const board = await page()
  try {
    const html = (await board.call('GET', `/?t=${board.token}`)).body
    const words = JSON.parse(html.match(/<script[^>]*id="words"[^>]*>([\s\S]*?)<\/script>/)[1])
    const older = Array.from({ length: 12 }, (_, index) => ({ key: `older:retained::synthetic-${index}@synthetic-${index}`, canHide: false, project: 'Demo', agent: 'codex', task: `Plan ${index}`, text: `Synthetic question ${index}, OK?`, note: '', context: '', when: '4 days ago', questionId: `synthetic-${index}` }))
    const model = { counts: { waiting: 0, active: 0, due: 0, today: 0 }, groups: [], hidden: [], idle: [], stopped: [], turns: [], recent: [], asks: [], reminder: [], older, stoppedAsking: 12 }
    const dom = await pageDom(html, model, { post: async () => { throw new Error('synthetic offline') } })
    const walk = node => node.childNodes.flatMap(child => [child, ...walk(child)])
    const shown = () => walk(dom.node('board')).filter(node => node.className === 'q').length
    const navigation = () => walk(dom.node('board')).filter(node => node.tag === 'button' && node.getAttribute('data-nav') !== null)
    // The Needs you sheet's foot says how many old questions are kept for review and opens them in place.
    const line = walk(dom.node('board')).find(node => node.tag === 'p' && node.textContent === words.pgOlder.replace('\u0001', '12'))
    assert.ok(line, 'the line for the questions of stopped sessions')
    const showAll = words.showAllQuestions.replace('\u0001', '12')
    const seeAll = navigation().find(button => button.textContent === words.pgSeeAll)
    assert.ok(seeAll)
    assert.equal(seeAll.getAttribute('aria-expanded'), 'false')
    assert.deepEqual(navigation().map(button => button.textContent), [words.pgSeeAll, showAll])
    assert.equal(shown(), 10)
    seeAll.click()
    await dom.flush()
    assert.equal(seeAll.getAttribute('aria-expanded'), 'true')
    const all = navigation().find(button => button.textContent === showAll)
    assert.ok(all)
    all.click()
    await dom.flush()
    assert.equal(shown(), 12)
    assert.equal(navigation().some(button => button.textContent === showAll), false)
    // The choice survives the next redraw, and none of this reached the server.
    await dom.redraw({ ...model })
    assert.equal(shown(), 12)
    assert.deepEqual(dom.requests, [])
  } finally { await board.close() }
})

test('the page offers Already answered, hide on an Older question that can be hidden, and says review only on one that cannot', async () => {
  const board = await page()
  try {
    const html = (await board.call('GET', `/?t=${board.token}`)).body
    const words = JSON.parse(html.match(/<script[^>]*id="words"[^>]*>([\s\S]*?)<\/script>/)[1])
    const entry = (index, canHide) => ({ key: `older:retained::synthetic-${index}@synthetic-${index}`, canHide, project: 'Demo', agent: 'codex', task: `Plan ${index}`, text: `Synthetic question ${index}, OK?`, note: '', context: '', when: '9 days ago', questionId: `synthetic-${index}` })
    const model = { counts: { waiting: 0, active: 0, due: 0, today: 0 }, groups: [], hidden: [], idle: [], stopped: [], turns: [], recent: [], asks: [], reminder: [], older: [entry(0, true), entry(1, false)], stoppedAsking: 2 }
    const dom = await pageDom(html, model, { post: async () => ({ ok: true, json: async () => ({ ok: true, note: 'Hidden' }) }) })
    const walk = node => node.childNodes.flatMap(child => [child, ...walk(child)])
    const cards = walk(dom.node('board')).filter(node => node.tag === 'div' && node.getAttribute('data-card-key') !== null)
    const textOf = card => walk(card).filter(node => node.tag === 'button' || node.className === 'note').map(node => node.textContent)
    assert.deepEqual(cards.map(card => card.getAttribute('data-card-key')), ['older:retained::synthetic-0@synthetic-0', 'older:retained::synthetic-1@synthetic-1'])
    assert.ok(textOf(cards[0]).includes(words.answeredHide))
    assert.ok(!textOf(cards[0]).includes(words.questionReviewOnly))
    assert.ok(!textOf(cards[1]).includes(words.answeredHide))
    assert.ok(textOf(cards[1]).includes(words.questionReviewOnly))
    walk(cards[0]).find(node => node.tag === 'button' && node.textContent === words.answeredHide).click()
    await dom.flush()
    await dom.flush()
    assert.deepEqual(dom.requests.map(one => [one.path, one.body.key, one.body.type]), [['/api/act', 'older:retained::synthetic-0@synthetic-0', 'hide']])
  } finally { await board.close() }
})

test('a refusal on the page stays visible after its card is removed by a redraw', async () => {
  const board = await page()
  try {
    const html = (await board.call('GET', `/?t=${board.token}`)).body
    const words = JSON.parse(html.match(/<script[^>]*id="words"[^>]*>([\s\S]*?)<\/script>/)[1])
    const base = { counts: { waiting: 0, active: 0, due: 0, today: 0 }, groups: [], hidden: [], idle: [], stopped: [], turns: [], recent: [], asks: [] }
    const ask = { key: 'gone-card', task: 'Removed task', project: 'Demo', text: 'Keep it, OK?', kind: 'confirm', answers: [], canTick: false, canHide: true, command: null, reopen: null, link: null, send: 'copy', fp: 'old' }
    let finish
    const pending = new Promise(done => { finish = done })
    const dom = await pageDom(html, { ...base, asks: [ask] }, { post: () => pending })
    dom.buttons().find(button => button.textContent === words.answeredHide).click()
    await dom.flush()
    await dom.redraw(base)
    assert.ok(dom.node('board').firstChild.textContent.includes('Removed task'))
    assert.ok(dom.node('board').firstChild.textContent.includes(words.pressPending) || dom.node('board').firstChild.textContent.includes('…'))
    finish({ ok: false, json: async () => ({ note: 'That line changed' }) })
    await dom.flush(); await dom.flush()
    const card = dom.node('board').firstChild
    assert.ok(card.textContent.includes('Removed task'))
    assert.ok(card.textContent.includes('That line changed'))
    assert.equal(pressWalk(dom.node('board')).filter(node => node.className?.includes('press-result') && node.textContent === 'That line changed').length, 1)
    await dom.redraw({ ...base, counts: { ...base.counts, active: 1 } })
    assert.ok(dom.node('board').firstChild.textContent.includes('That line changed'))
    dom.node('close').click()
    assert.ok(!dom.node('board').textContent.includes('That line changed'))
  } finally { await board.close() }
})

test('a question shown again from the terminal drops the Hidden notice on the page', async () => {
  const board = await page()
  try {
    const html = (await board.call('GET', `/?t=${board.token}`)).body
    const words = JSON.parse(html.match(/<script[^>]*id="words"[^>]*>([\s\S]*?)<\/script>/)[1])
    const text = 'Publish the gateway to staging, OK?'
    const note = `Hidden: “${text}”; it comes back when the question changes.`
    const ask = { key: 'ask-demo', task: 'Question card', project: 'Demo', text, kind: 'confirm', chip: 'Confirm', answers: ['Yes', 'No'], canTick: false, canHide: true, command: null, reopen: null, link: null, send: 'copy', fp: 'first' }
    const base = { counts: { waiting: 1, active: 0, due: 0, today: 0 }, groups: [], hidden: [], idle: [], stopped: [], turns: [], recent: [], asks: [ask] }
    const hidden = { ...base, counts: { waiting: 0, active: 0, due: 0, today: 0 }, asks: [], hidden: [{ key: 'hidden:demo', task: 'Question card', text, project: 'Demo' }] }
    const dom = await pageDom(html, base, { post: async () => ({ ok: true, json: async () => ({ ok: true, note }) }) })
    dom.buttons().find(button => button.textContent === words.answeredHide).click()
    await dom.flush()
    await dom.flush()
    assert.ok(pageCardResults(dom, 'ask-demo').some(node => node.textContent === note))
    // The terminal board shows the question again: the page next updates to the hidden
    // shelf, then to the question back on its card, with no Hidden notice left on it.
    await dom.redraw(hidden)
    await dom.redraw(base)
    assert.ok(!pageCardResults(dom, 'ask-demo').some(node => node.textContent.includes('Hidden:')))
    assert.ok(!dom.node('board').textContent.includes('Hidden:'))
  } finally { await board.close() }
})

test('pressing o on the keys board starts the live page with a link when no window is requested and writes no static page', async () => {
  const board = serveIn()
  const urls = []
  try {
    const result = spawnSync(process.execPath, [board.script, '--keys', 'o', '--no-open'], { encoding: 'utf8', timeout: 20000, windowsHide: true, env: board.env })
    const url = board.urlOf(result.stdout)
    if (url) urls.push(url)
    assert.equal(result.status, 0, result.stderr)
    assert.ok(url, result.stdout)
    assert.doesNotMatch(result.stdout, /browser could not be started|Opened Agent Board/)
    assert.ok(!result.stdout.includes(board.dir))
    assert.ok(!existsSync(join(board.dir, 'progress.html')))
    assert.ok(existsSync(board.served), 'the live server address must be recorded')
  } finally { await board.end(urls) }
})

test('a browser that exits with an error at once is not reported as opened: the next opener is tried, then the link is printed', { skip: process.platform !== 'linux' }, async () => {
  const board = serveIn()
  const urls = []
  const bin = mkdtempSync(join(tmpdir(), 'agent-board-browsers-'))
  const log = join(bin, 'tried.log')
  const openers = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge', 'microsoft-edge-stable', 'xdg-open']
  const fake = (name, code) => {
    writeFileSync(join(bin, name), `#!/bin/sh\necho ${name} >> '${log}'\nexit ${code}\n`)
    chmodSync(join(bin, name), 0o755)
  }
  const press = () => {
    // The openers here are fakes, so this one test lets a test-started board open them (#959).
    const result = spawnSync(process.execPath, [board.script, '--keys', 'o'], { encoding: 'utf8', timeout: 20000, windowsHide: true, env: { ...board.env, PATH: bin, AGENT_BOARD_TEST_PID: '' } })
    assert.doesNotMatch(result.stdout, /http:\/\/127\.0\.0\.1:\d+\/\?t=/)
    const url = board.urlOf(result.stdout) ?? (() => {
      try { return JSON.parse(readFileSync(board.served, 'utf8')).url } catch { return null }
    })()
    if (url) urls.push(url)
    assert.equal(result.status, 0, result.stderr)
    return result.stdout
  }
  try {
    for (const name of openers) fake(name, 1)
    const failed = press()
    assert.ok(board.openUrlOf(failed), failed)
    assert.doesNotMatch(failed, /Opened Agent Board/)
    assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), openers)
    fake('google-chrome', 0)
    // A launcher that exits cleanly loads no page here, so the press says a window was started and
    // still leaves a fresh one-use link.
    const opened = press()
    assert.doesNotMatch(opened, /Opened Agent Board/)
    assert.match(opened, /A browser window was started/)
    assert.ok(board.openUrlOf(opened), opened)
  } finally {
    await board.end(urls)
    rmSync(bin, { recursive: true, force: true })
  }
})

test('in --watch a late browser-open note never shows under another card', () => {
  const root = mkdtempSync(join(tmpdir(), 'board-watch-late-open-'))
  try {
    const path = join(root, 'progress.md')
    const script = join(root, 'agent-board.mjs')
    const preload = join(root, 'preload.mjs')
    writeFileSync(path, '# Progress\n## Demo\n### Synthetic task\n- [ ] Next step\n- [ ] Later step\n')
    const opening = BOARD_SCRIPT.indexOf('var openPage = async () => {')
    const opened = BOARD_SCRIPT.indexOf('var openPageSurface =', opening)
    assert.ok(opening > 0 && opened > opening)
    const fixture = `${BOARD_SCRIPT.slice(0, opening)}var openPage = () => globalThis.fixturePage()\n${BOARD_SCRIPT.slice(opened)}`
    writeFileSync(script, `globalThis.AGENT_BOARD = ${JSON.stringify({ path, lang: 'en' })}\n${fixture}`)
    writeFileSync(preload, `import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { syncBuiltinESMExports } from 'node:module'
Object.defineProperty(process.stdin, 'isTTY', { value: true })
process.stdin.setRawMode = () => {}
// The board draws only on a terminal; a pipe gets it once as plain text.
Object.defineProperty(process.stdout, 'isTTY', { value: true })
let finishOpen
globalThis.fixturePage = () => new Promise(done => { finishOpen = done })
const write = process.stdout.write.bind(process.stdout)
let drawn = false
process.stdout.write = function (text, ...rest) {
  const result = write(text, ...rest)
  if (!drawn && String(text).startsWith('\\x1b[H')) {
    drawn = true
    queueMicrotask(async () => {
      process.stdin.emit('data', 'o')
      process.stdin.emit('data', 'x')
      finishOpen({ note: ${JSON.stringify(EN.boardPageWindowOpened)}, isOpen: true })
      await Promise.resolve()
      process.stdin.emit('data', 'q')
    })
  }
  return result
}
`)
    const result = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, script, '--watch'], { encoding: 'utf8', timeout: 10000, windowsHide: true, env: { ...process.env, CLAUDE_PROGRESS_FILE: '', NO_COLOR: '1' } })
    assert.equal(result.status, 0, result.stderr)
    const frame = result.stdout.split('\x1b[H').at(-1)
    assert.ok(frame.includes('Synthetic task'), frame)
    assert.match(frame, /^Opened Agent Board/m)
    assert.doesNotMatch(frame, /^\s+Opened Agent Board/m)
  } finally { assert.ok(resolve(root).startsWith(resolve(tmpdir()) + sep)); rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

test('the local serve page names only the file it cannot read or write', { timeout: 30_000 }, async () => {
  const faults = mkdtempSync(join(tmpdir(), 'board-local-file-only-'))
  const preload = join(faults, 'fault.cjs')
  const flag = join(faults, 'deny-read')
  writeFileSync(preload, `const fs = require('node:fs')
const { syncBuiltinESMExports } = require('node:module')
const read = fs.readFileSync
const rename = fs.renameSync
fs.readFileSync = (path, ...args) => { if (String(path).includes('-journal-') && fs.existsSync(${JSON.stringify(flag)})) throw Object.assign(new Error('synthetic read refusal'), { code: 'EACCES' }); return read(path, ...args) }
fs.renameSync = (from, to) => { if (String(to).includes('-journal-')) throw Object.assign(new Error('synthetic write refusal'), { code: 'EIO' }); return rename(from, to) }
syncBuiltinESMExports()
`)
  const board = await page('', { NODE_OPTIONS: `--require ${JSON.stringify(preload)}` })
  try {
    const before = readFileSync(board.path, 'utf8')
    const now = new Date()
    const journal = `progress-journal-${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}.md`
    const row = await board.rowOf('Fabrikam fellowship')
    const written = await board.call('POST', '/api/act', { body: { key: row.key, type: 'tick', text: 'Ask two referees', fp: row.fp } })
    assert.equal(written.status, 409, written.body)
    assert.equal(written.json().note, EN.boardStorageFailed(EN.fileNamed(journal), EN.storageUnknown))
    assert.ok(!written.json().note.includes(board.dir), written.body)
    assert.equal(readFileSync(board.path, 'utf8'), before)
    writeFileSync(flag, '')
    const read = await board.call('GET', '/api/board')
    assert.equal(read.status, 409, read.body)
    assert.equal(read.json().note, EN.boardStorageFailed(EN.fileNamed(journal), EN.storageUnreadable))
    assert.ok(!read.json().note.includes(board.dir), read.body)
  } finally {
    await board.close()
    assert.ok(resolve(faults).startsWith(resolve(tmpdir()) + sep))
    rmSync(faults, { recursive: true, force: true })
  }
})

test('a refused press on the page shows its reason in the alert colour next to its card', async () => {
  const board = await page()
  try {
    const html = (await board.call('GET', `/?t=${board.token}`)).body
    const words = JSON.parse(html.match(/<script[^>]*id="words"[^>]*>([\s\S]*?)<\/script>/)[1])
    const base = { counts: { waiting: 1, active: 0, due: 0, today: 0 }, groups: [], hidden: [], idle: [], stopped: [], turns: [], recent: [] }
    const ask = { key: 'refused-card', task: 'Synthetic task', project: 'Demo', text: 'Keep it, OK?', kind: 'confirm', answers: [], canTick: false, canHide: true, command: null, reopen: null, link: null, send: 'copy', fp: 'before' }
    let finish
    const dom = await pageDom(html, { ...base, asks: [ask] }, { post: () => new Promise(done => { finish = done }) })
    dom.buttons().find(button => button.textContent === words.answeredHide).click()
    assert.equal(pageCardResults(dom, ask.key)[0].textContent, words.pressPending)
    finish({ ok: false, json: async () => ({ note: 'Synthetic refusal' }) })
    await dom.flush(); await dom.flush()
    const [result] = pageCardResults(dom, ask.key)
    assert.equal(result.textContent, 'Synthetic refusal')
    assert.match(result.className, /\balert\b/)
    assert.ok(html.includes('.press-result.alert{color:var(--alert)}'))
    assert.ok(html.includes('.press-result.done{color:var(--done)}'))
    assert.ok(html.includes('.press-result:empty{display:none}'))
    assert.equal(dom.node('note').textContent, '')
  } finally { await board.close() }
})

test('terminal refusals and storage errors use the alert colour while successes use done', async () => {
  const fixture = await pressRuntime()
  const { runtime } = fixture
  try {
    const cell = PRESS_CELLS.find(cell => cell.kind === 'hand-kept')
    for (const failing of [false, true]) {
      fixture.reset(cell)
      const current = runtime.view()
      const items = runtime.boardItems(current, [])
      const item = items.find(item => item.type === 'ask' && item.ask.task === cell.title)
      const state = { ...runtime.emptyBoardState, key: item.key, selected: items.indexOf(item) }
      const opening = runtime.press(runtime.pinned(state, items), 'o').state
      assert.equal(opening.tone, 'quiet')
      assert.equal(opening.note, runtime.s.pressPending)
      const pending = runtime.boardScreen(current, [], opening, runtime.s, { width: 200, isColor: true })
      assert.ok(pending.includes(`${INK.muted}${runtime.s.pressPending}`))
      assert.ok(!pending.includes(`${INK.alert}${runtime.s.pressPending}`))
      const refusal = runtime.press(runtime.pinned(state, items), 'a').state
      const refused = runtime.boardScreen(current, [], refusal, runtime.s, { width: 200, isColor: true })
      assert.ok(refused.includes(`${INK.alert}${refusal.note}`))
      fixture.enable(failing)
      const pressed = runtime.press(runtime.pinned(state, items), 'x').state
      const shown = runtime.boardScreen(runtime.view(), [], pressed, runtime.s, { width: 1000, isColor: true })
      assert.equal(pressed.tone, failing ? 'alert' : 'done')
      assert.ok(shown.includes(`${failing ? INK.alert : INK.done}${pressed.note}`))
      fixture.disable()
    }
  } finally { fixture.close() }
})

test('a new page press clears finished copy text and keeps other pending results', async () => {
  const board = await page()
  try {
    const html = (await board.call('GET', `/?t=${board.token}`)).body
    const words = JSON.parse(html.match(/<script[^>]*id="words"[^>]*>([\s\S]*?)<\/script>/)[1])
    const base = { counts: { waiting: 2, active: 0, due: 0, today: 0 }, groups: [], hidden: [], idle: [], stopped: [], turns: [], recent: [] }
    const asks = ['a', 'b'].map(key => ({ key, task: `Card ${key}`, project: 'Demo', text: `Question ${key}?`, kind: 'confirm', chip: 'Confirm', answers: [], canTick: false, canHide: true, command: `copy-${key}`, reopen: null, link: null, send: 'copy', fp: key }))
    let finish
    const pending = new Promise(resolve => { finish = resolve })
    const dom = await pageDom(html, { ...base, asks }, { post: async () => pending })
    const copyA = dom.buttons().find(button => button.textContent === words.serveCopyCommand)
    assert.ok(copyA)
    copyA.click()
    await dom.flush()
    const walk = node => [node, ...node.childNodes.flatMap(walk)]
    assert.ok(walk(dom.node('board')).some(node => node.tag === 'textarea' && node.value === 'copy-a'))
    const hides = dom.buttons().filter(button => button.textContent === words.answeredHide)
    assert.equal(hides.length, 2)
    hides[1].click()
    await dom.flush()
    dom.node('relay').click()
    await dom.flush()
    const shown = walk(dom.node('board'))
    assert.ok(!shown.some(node => node.tag === 'textarea' && node.value === 'copy-a'))
    assert.ok(shown.some(node => node.className?.includes('press-result') && node.textContent !== ''))
    finish({ ok: true, json: async () => ({ note: 'Hidden.' }) })
    await dom.flush()
  } finally { await board.close() }
})

test('the terminal board prints one final result for repeated empty actions and quit', () => {
  const shown = run('en', ['--keys', 'x u q'])
  assert.equal(shown.match(/There is nothing to change here\./g)?.length, 1)
  assert.doesNotMatch(shown, /Action completed\./)
  assert.equal(run('en', ['--keys', 'q']).includes('Action completed.'), false)
})

test('the phone page explains how to open a new address in every language without LAN access', async () => {
  const lines = {
    en: "Can't reach the board. On the computer, run agent-board --lan again and open the new address.",
    'zh-TW': '連不上看板。請在電腦上再執行一次 agent-board --lan，再開啟新的網址。',
    'zh-CN': '连不上看板。请在电脑上再运行一次 agent-board --lan，再打开新地址。',
  }
  for (const [lang, line] of Object.entries(lines)) {
    const source = `${BOARD_SCRIPT}\nprocess.stdout.write(servePage(STRINGS[${JSON.stringify(lang)}], 'synthetic', true))\n`
    const html = run(lang, ['--chat'], {}, FILE, source)
    const dom = await pageDom(html, null, { getBoard: async () => { throw new Error('Synthetic connection refused') } })
    await dom.settle()
    assert.equal(dom.node('offline').textContent, line)
  }
})

test('the board page marks its polls as the page and tells the board when it leaves (#265)', async () => {
  const source = `${BOARD_SCRIPT}
process.stdout.write(servePage(STRINGS.en, 'synthetic'))
`
  const html = run('en', ['--chat'], {}, FILE, source)
  const polls = []
  const dom = await pageDom(html, null, { width: 1000, getBoard: async options => { polls.push(options.headers); return { ok: true, json: async () => ({ model: { asks: [], groups: [], hidden: [], idle: [], stopped: [], turns: [], recent: [], now: 1 }, now: 1 }) } } })
  await dom.settle()
  assert.ok(polls.length > 0, 'the page polls the board')
  const named = polls[0]['x-board-page']
  assert.match(named, /^[\w-]{1,64}$/, 'the page names itself in a form the board accepts')
  for (const headers of polls) assert.equal(headers['x-board-page'], named, 'every poll names the same page, so scripts reading the board do not count as one and two pages stay apart')
  assert.equal(dom.sent.length, 0)
  assert.ok(polls.every(headers => headers['x-board-visible'] === '1'), 'a shown page says it is visible')
  // A tab put in the background says so with its next poll, so it no longer counts as a window the person can see.
  dom.hideTab()
  await dom.redraw({ asks: [], groups: [], hidden: [], idle: [], stopped: [], turns: [], recent: [] })
  assert.equal(polls.at(-1)['x-board-visible'], '0', 'a hidden page says it is hidden')
  dom.showTab()
  await dom.redraw({ asks: [], groups: [], hidden: [], idle: [], stopped: [], turns: [], recent: [] })
  assert.equal(polls.at(-1)['x-board-visible'], '1')
  dom.leave()
  await dom.settle()
  const gone = dom.sent.filter(one => one.path === '/api/page-gone')
  assert.equal(gone.length, 1, 'leaving tells the board once')
  assert.equal(gone[0].keepalive, true, 'the request outlives the closing page')
  assert.equal(gone[0].headers['x-board-token'], 'x')
  assert.equal(gone[0].headers['x-board-page'], named, 'the page that leaves is the one that was polling')
})

test('a page restored from the back/forward cache polls under a new page id (#1028)', async () => {
  const source = `${BOARD_SCRIPT}
process.stdout.write(servePage(STRINGS.en, 'synthetic'))
`
  const html = run('en', ['--chat'], {}, FILE, source)
  const polls = []
  const dom = await pageDom(html, null, { width: 1000, getBoard: async options => { polls.push(options.headers); return { ok: true, json: async () => ({ model: { asks: [], groups: [], hidden: [], idle: [], stopped: [], turns: [], recent: [] }, now: 1 }) } } })
  await dom.settle()
  const first = polls[0]['x-board-page']
  dom.leave()
  await dom.settle()
  // A page that only went into the cache and comes back keeps its document, but the board has forgotten that id.
  const before = polls.length
  dom.restore(true)
  await dom.settle()
  assert.ok(polls.length > before, 'a restored page asks for the board at once')
  const second = polls.at(-1)['x-board-page']
  assert.match(second, /^[\w-]{1,64}$/)
  assert.notEqual(second, first, 'a restored page names itself anew')
  // A page shown again without having been cached keeps its id and asks nothing extra.
  const same = polls.length
  dom.restore(false)
  await dom.settle()
  assert.equal(polls.length, same)
})

test('a paired page restored from the back/forward cache drops its approval secret and ignores late moved replies from its earlier page id (#1436 review)', async () => {
  const source = `${BOARD_SCRIPT}
process.stdout.write(servePage(STRINGS.en, 'synthetic'))
`
  const html = run('en', ['--chat'], {}, FILE, source)
  const polls = []
  let holdNextPoll = null
  let moveRestored = false
  const dom = await pageDom(html, null, {
    width: 1000,
    hash: '#k=synthetic-key',
    getBoard: async options => {
      polls.push(options.headers)
      if (holdNextPoll !== null) {
        const next = holdNextPoll
        holdNextPoll = null
        return await next
      }
      if (moveRestored) return { ok: true, json: async () => ({ moved: true }) }
      return { ok: true, json: async () => ({ model: { asks: [], groups: [], hidden: [], idle: [], stopped: [], turns: [], recent: [] }, now: 1 }) }
    },
    post: async req => {
      if (req.path === '/api/approvals/pair') return { ok: true, json: async () => ({ secret: 'sec-initial' }) }
      return { ok: true, json: async () => ({}) }
    },
  })
  await dom.settle()
  const first = polls[0]['x-board-page']
  assert.equal(polls[0]['x-board-approve'], 'sec-initial')

  // An in-flight poll that left before pagehide and receives { moved: true } after pageshow must not close the restored page (#1436 review).
  let releaseStale
  holdNextPoll = new Promise(resolve => { releaseStale = resolve })
  await dom.redraw({ asks: [], groups: [], hidden: [], idle: [], stopped: [], turns: [], recent: [] })

  dom.leave({ persisted: true })
  await dom.flush()
  assert.ok(dom.requests.some(r => r.path === '/api/page-gone'))

  const before = polls.length
  dom.restore(true)
  await dom.flush()
  releaseStale({ ok: true, json: async () => ({ moved: true }) })
  await dom.settle()
  assert.equal(dom.node('side').hidden, false)
  assert.equal(dom.sent.some(s => s.path === '/api/approvals/restore'), false)
  assert.ok(polls.length > before)
  for (const poll of polls.slice(before)) {
    assert.notEqual(poll['x-board-page'], first)
    assert.equal(poll['x-board-approve'], undefined)
  }

  // A moved reply for the restored page id itself closes it.
  moveRestored = true
  await dom.redraw({ asks: [], groups: [], hidden: [], idle: [], stopped: [], turns: [], recent: [] })
  assert.equal(dom.node('side').hidden, true)
})

test('a late failure of a poll sent under an earlier page id does not mark a persisted pageshow page offline (#1475)', async () => {
  const source = `${BOARD_SCRIPT}
process.stdout.write(servePage(STRINGS.en, 'synthetic'))
`
  const html = run('en', ['--chat'], {}, FILE, source)
  const emptyModel = { asks: [], groups: [], hidden: [], idle: [], stopped: [], turns: [], recent: [] }
  const polls = []
  let holdNextPoll = null
  let failRestored = false
  const dom = await pageDom(html, null, {
    width: 1000,
    getBoard: async options => {
      polls.push(options.headers)
      if (holdNextPoll !== null) {
        const next = holdNextPoll
        holdNextPoll = null
        return await next
      }
      if (failRestored) return Promise.reject(new Error('synthetic offline failure'))
      return { ok: true, json: async () => ({ model: emptyModel, now: 1 }) }
    },
  })
  await dom.settle()
  const firstPage = polls[0]['x-board-page']

  let rejectStale
  holdNextPoll = new Promise((_, reject) => { rejectStale = reject })
  await dom.redraw(emptyModel)

  dom.leave({ persisted: true })
  await dom.flush()
  const before = polls.length
  dom.restore(true)
  await dom.flush()
  rejectStale(new Error('synthetic late poll failure from bfcache'))
  await dom.settle()

  // The restored page switched pageId before the old poll rejected, so it stays online with active buttons.
  assert.ok(polls.length > before)
  assert.notEqual(polls.at(-1)['x-board-page'], firstPage)
  assert.equal(dom.node('offline').textContent, '')
  assert.notEqual(lightsOf(dom)[0], 'is-offline')
  assert.ok(dom.allButtons().filter(button => button.getAttribute('data-local') === null).some(button => !button.disabled))

  // A failure on the restored page's own id still marks it offline.
  failRestored = true
  await dom.redraw(emptyModel)
  assert.equal(dom.node('offline').textContent, JSON.parse(dom.node('words').textContent).serveOffline)
  assert.deepEqual(lightsOf(dom), ['is-offline', 'is-offline', 'is-offline'])
})

test('a page the board says was replaced stops asking and shows one line (#265)', async () => {
  const source = `${BOARD_SCRIPT}
process.stdout.write(servePage(STRINGS.en, 'synthetic'))
`
  const html = run('en', ['--chat'], {}, FILE, source)
  let polls = 0
  const dom = await pageDom(html, null, { width: 1000, getBoard: async () => { polls += 1; return { ok: true, json: async () => ({ moved: true }) } } })
  await dom.settle()
  assert.equal(polls, 1, 'the page asked once')
  assert.match(dom.node('main').textContent, /The board moved to a newer tab/)
  const before = polls
  await dom.redraw({ asks: [], groups: [], hidden: [], idle: [], stopped: [], turns: [], recent: [] }).catch(() => {})
  assert.equal(polls, before, 'a replaced page asks no more')
})

test('an old page rejected by a restarted server shows the offline line', async () => {
  const source = `${BOARD_SCRIPT}\nprocess.stdout.write(servePage(STRINGS.en, 'synthetic'))\n`
  const html = run('en', ['--chat'], {}, FILE, source)
  const dom = await pageDom(html, null, { getBoard: async () => ({ ok: false, json: async () => ({}) }) })
  await dom.settle()
  assert.equal(dom.node('offline').textContent, JSON.parse(dom.node('words').textContent).serveOffline)
  assert.ok(dom.allButtons().filter(button => button.getAttribute('data-local') === null).every(button => button.disabled))
})

test('every press on a page whose server restarted with a new key shows the offline line at once', async () => {
  const board = await page()
  try {
    const model = (await board.call('GET', '/api/board')).json().model
    const html = (await board.call('GET', `/?t=${board.token}`)).body
    for (const action of ['close', 'tick', 'tidy']) {
      let isRestarted = false
      let refreshes = 0
      const rejected = () => ({ ok: false, json: async () => ({}) })
      const dom = await pageDom(html, model, {
        getBoard: async () => {
          if (isRestarted) { refreshes += 1; return rejected() }
          return { ok: true, json: async () => ({ model, now: 1 }) }
        },
        post: async () => { isRestarted = true; return rejected() },
      })
      await dom.settle()
      const words = JSON.parse(dom.node('words').textContent)
      assert.equal(dom.node('offline').textContent, '', action)
      const button = action === 'close' ? dom.node('close') : dom.allButtons().find(button => action === 'tidy' ? button.textContent === words.archiveNow : button.textContent === EN.serveTickNext('Ask two referees'))
      assert.ok(button && !button.disabled, action)
      button.click()
      await dom.settle()
      assert.equal(dom.node('offline').textContent, words.serveOffline, action)
      assert.notEqual(dom.node('note').textContent, '…', action)
      assert.equal(dom.requests.length, 1, action)
      assert.equal(refreshes, 1, `${action}: refreshes without waiting for a poll`)
      assert.ok(dom.allButtons().filter(button => button.getAttribute('data-local') === null).every(button => button.disabled), action)
    }
  } finally { await board.close() }
})

// #1830: "Answered, hide" stayed at "Working…" with no result and no reason, in every language.
for (const lang of ['en', 'zh-TW', 'zh-CN']) {
  const hideCase = () => {
    const ask = { key: 'hide-card', task: 'Synthetic task', project: 'Demo', text: 'Keep it, OK?', kind: 'confirm', answers: [], canTick: false, canHide: true, unhideKey: 'hidden:hide-card', command: null, reopen: null, link: null, send: 'copy', fp: 'before' }
    const base = { counts: { waiting: 1, active: 0, due: 0, today: 0 }, groups: [], hidden: [], idle: [], stopped: [], turns: [], recent: [], asks: [ask] }
    const hidden = { ...base, counts: { waiting: 0, active: 0, due: 0, today: 0 }, asks: [], hidden: [{ key: 'hidden:hide-card', task: 'Synthetic task', text: ask.text, project: 'Demo' }] }
    return { ask, base, hidden }
  }
  test(`#1830 (${lang}): a hide the board never answers says why on the card instead of staying at Working…`, async () => {
    const board = await page('', {}, ['--lang', lang])
    try {
      const html = (await board.call('GET', `/?t=${board.token}`)).body
      const words = JSON.parse(html.match(/<script[^>]*id="words"[^>]*>([\s\S]*?)<\/script>/)[1])
      const { ask, base } = hideCase()
      const dom = await pageDom(html, base, { post: () => new Promise(() => {}) })
      dom.buttons().find(button => button.textContent === words.answeredHide).click()
      await dom.flush()
      assert.equal(pageCardResults(dom, ask.key)[0].textContent, words.pressPending)
      dom.timePress()
      await dom.flush()
      const line = pageCardResults(dom, ask.key)[0]
      assert.equal(line.textContent, words.pressTimedOut)
      assert.notEqual(words.pressTimedOut, undefined)
      assert.match(line.className, /alert/)
    } finally { await board.close() }
  })
  test(`#1830 (${lang}): a hide the board wrote leaves Needs you on the next draw and leaves no Working… behind`, async () => {
    const board = await page('', {}, ['--lang', lang])
    try {
      const html = (await board.call('GET', `/?t=${board.token}`)).body
      const words = JSON.parse(html.match(/<script[^>]*id="words"[^>]*>([\s\S]*?)<\/script>/)[1])
      const { base, hidden } = hideCase()
      const dom = await pageDom(html, base, { post: () => new Promise(() => {}) })
      dom.buttons().find(button => button.textContent === words.answeredHide).click()
      await dom.flush()
      await dom.redraw(hidden)
      assert.equal(pressWalk(dom.node('board')).filter(node => node.getAttribute('data-card-key') === 'hide-card').length, 0)
      assert.ok(!dom.node('board').textContent.includes(words.pressPending), dom.node('board').textContent)
      // The timer firing after the hidden draw adds no warning.
      dom.timePress()
      await dom.flush()
      assert.ok(!dom.node('board').textContent.includes(words.pressTimedOut), dom.node('board').textContent)
    } finally { await board.close() }
  })
}

test('#1830: a hide that times out and is then written leaves no timed-out warning once the hidden shelf shows it', async () => {
  const board = await page()
  try {
    const html = (await board.call('GET', `/?t=${board.token}`)).body
    const words = JSON.parse(html.match(/<script[^>]*id="words"[^>]*>([\s\S]*?)<\/script>/)[1])
    const ask = { key: 'hide-card', task: 'Synthetic task', project: 'Demo', text: 'Keep it, OK?', kind: 'confirm', answers: [], canTick: false, canHide: true, unhideKey: 'hidden:hide-card', command: null, reopen: null, link: null, send: 'copy', fp: 'before' }
    const base = { counts: { waiting: 1, active: 0, due: 0, today: 0 }, groups: [], hidden: [], idle: [], stopped: [], turns: [], recent: [], asks: [ask] }
    const hidden = { ...base, counts: { waiting: 0, active: 0, due: 0, today: 0 }, asks: [], hidden: [{ key: 'hidden:hide-card', task: 'Synthetic task', text: ask.text, project: 'Demo' }] }
    const dom = await pageDom(html, base, { post: () => new Promise(() => {}) })
    dom.buttons().find(button => button.textContent === words.answeredHide).click()
    await dom.flush()
    dom.timePress()
    await dom.flush()
    assert.equal(pageCardResults(dom, ask.key)[0].textContent, words.pressTimedOut)
    await dom.redraw(hidden)
    assert.ok(!dom.node('board').textContent.includes(words.pressTimedOut), dom.node('board').textContent)
    assert.ok(!dom.node('board').textContent.includes(words.pressPending), dom.node('board').textContent)
  } finally { await board.close() }
})

// #1786: the board's next draw can take the hidden card away before the hide's own answer comes back. The
// answer is then drawn as a lost result, and it must carry Show again: the hidden shelf leaves its own
// button out while that notice is up, so without it the question has no way back.
test('#1786: a hide whose card is drawn away before its answer still offers Show again on the lost result', async () => {
  const { servePage } = await sourceBoard()
  const html = servePage(EN, 'synthetic')
  const ask = { key: 'hide-race', task: 'Synthetic task', project: 'Demo', text: 'Blue or green?', kind: 'choose', answers: ['Blue', 'green'], canTick: false, canHide: true, unhideKey: 'hidden:hide-race', command: null, reopen: null, link: null, send: 'copy', fp: 'before' }
  const base = { counts: { waiting: 1, active: 0, due: 0, today: 0 }, groups: [], hidden: [], idle: [], stopped: [], turns: [], recent: [], asks: [ask] }
  const hidden = { ...base, counts: { waiting: 0, active: 0, due: 0, today: 0 }, asks: [], hidden: [{ key: 'hidden:hide-race', project: 'Demo', agent: 'codex', task: 'Synthetic task', text: ask.text }] }
  let answer
  const answered = new Promise(done => { answer = done })
  const calls = []
  const dom = await pageDom(html, base, { post: async request => { calls.push(request.body); return request.body.type === 'hide' ? answered : { ok: true, json: async () => ({ ok: true, note: 'Shown again' }) } } })
  dom.buttons().find(button => button.textContent === EN.answeredHide).click()
  await dom.flush()
  // The draw that shows the hide written comes first; the hide's answer only after it.
  await dom.redraw(hidden)
  answer({ ok: true, json: async () => ({ ok: true, note: 'Hidden: "Blue or green?"' }) })
  await dom.settle()
  const lost = pressWalk(dom.node('board')).filter(node => node.tag === 'article' && String(node.className || '').split(' ').includes('lost') && node.textContent.includes('Hidden:'))
  assert.equal(lost.length, 1, dom.node('board').textContent)
  const again = pressWalk(lost[0]).filter(node => node.tag === 'button' && node.textContent === EN.showAgain)
  assert.equal(again.length, 1, 'the lost Hidden notice has its own Show again')
  again[0].click()
  await dom.settle()
  assert.deepEqual(calls.map(body => ({ key: body.key, type: body.type })), [{ key: 'hide-race', type: 'hide' }, { key: 'hidden:hide-race', type: 'unhide' }])
})

test('#1830: a hide the board refuses says the reason on the card', async () => {
  const board = await page()
  try {
    const html = (await board.call('GET', `/?t=${board.token}`)).body
    const words = JSON.parse(html.match(/<script[^>]*id="words"[^>]*>([\s\S]*?)<\/script>/)[1])
    const ask = { key: 'refuse-card', task: 'Synthetic task', project: 'Demo', text: 'Keep it, OK?', kind: 'confirm', answers: [], canTick: false, canHide: true, unhideKey: 'hidden:refuse-card', command: null, reopen: null, link: null, send: 'copy', fp: 'before' }
    const base = { counts: { waiting: 1, active: 0, due: 0, today: 0 }, groups: [], hidden: [], idle: [], stopped: [], turns: [], recent: [], asks: [ask] }
    const dom = await pageDom(html, base, { post: async () => ({ ok: false, json: async () => ({ note: 'Could not save that it was answered.' }) }) })
    dom.buttons().find(button => button.textContent === words.answeredHide).click()
    await dom.settle()
    assert.equal(pageCardResults(dom, ask.key)[0].textContent, 'Could not save that it was answered.')
  } finally { await board.close() }
})

test('the page helper flush leaves a pending press available to resolve', async () => {
  const source = `${BOARD_SCRIPT}\nprocess.stdout.write(servePage(STRINGS.en, 'synthetic'))\n`
  const html = run('en', ['--chat'], {}, FILE, source)
  const ask = { key: 'pending-card', task: 'Synthetic task', project: 'Demo', text: 'Keep it, OK?', kind: 'confirm', answers: [], canTick: false, canHide: true, command: null, reopen: null, link: null, send: 'copy', fp: 'before' }
  const model = { counts: { waiting: 1, active: 0, due: 0, today: 0 }, asks: [ask], hidden: [], idle: [], stopped: [], groups: [], turns: [], recent: [] }
  let finish
  const pending = new Promise(done => { finish = done })
  const dom = await pageDom(html, model, { post: async () => pending })
  const words = JSON.parse(html.match(/<script[^>]*id="words"[^>]*>([\s\S]*?)<\/script>/)[1])
  dom.buttons().find(button => button.textContent === words.answeredHide).click()
  await dom.flush()
  assert.equal(dom.requests.length, 1)
  const slot = () => pageCardResults(dom, ask.key)[0].textContent
  assert.equal(slot(), words.pressPending)
  finish({ ok: true, json: async () => ({ note: 'Synthetic finished' }) })
  await dom.settle()
  // The result shows beside the card that was pressed (#211).
  assert.equal(slot(), 'Synthetic finished')
})

test('L5 restarted server: an old page tab disables its buttons and says how to reconnect', { timeout: 30_000 }, async () => {
  const lines = {
    en: "Can't reach the board. Run agent-board again; it opens a new page, and you can close this one.",
    'zh-TW': '連不上看板。請再執行一次 agent-board；新的頁面會自動開啟，這個分頁可以關閉。',
    'zh-CN': '连不上看板。请再运行一次 agent-board；新页面会自动打开，这个标签页可以关闭。',
  }
  const phoneLines = {
    en: "Can't reach the board. On the computer, run agent-board --lan again and open the new address.",
    'zh-TW': '連不上看板。請在電腦上再執行一次 agent-board --lan，再開啟新的網址。',
    'zh-CN': '连不上看板。请在电脑上再运行一次 agent-board --lan，再打开新地址。',
  }
  for (const [lang, line] of Object.entries(lines)) {
    const board = await page('', {}, ['--lang', lang])
    try {
      // Each offline surface gets its own connected DOM before the same server stops.
      // Reusing that server keeps native permission setup out of the per-surface loop.
      const cases = []
      for (const failure of lang === 'en' ? ['poll', 'close', 'tick', 'tidy'] : ['poll']) {
        const model = (await board.call('GET', '/api/board')).json().model
        const html = (await board.call('GET', `/?t=${board.token}`)).body
        const response = reply => ({ ok: reply.status === 200, json: async () => reply.json() })
        const dom = await pageDom(html, model, {
          getBoard: async () => response(await board.call('GET', '/api/board')),
          post: async request => response(await board.call('POST', request.path, { body: request.body })),
        })
        await dom.settle()
        let phone
        if (failure === 'poll') {
          const opened = await board.call('POST', '/api/lan', { body: {} })
          if (opened.status === 200) {
            const url = new URL(opened.json().url)
            const home = await fetchAt(url.hostname, Number(url.port), 'GET', url.pathname + url.search)
            phone = await pageDom(home.body, model, { getBoard: async () => response(await board.call('GET', '/api/board')) })
            await phone.settle()
          }
        }
        assert.ok(dom.allButtons().length > 3)
        cases.push({ failure, dom, model, html, phone })
      }
      await board.call('POST', '/api/close', { body: {} })
      await board.exited
      for (const { failure, dom, model, html, phone } of cases) {
        if (failure === 'poll') {
          await dom.redraw(model)
          await dom.settle()
        } else {
          const words = JSON.parse(dom.node('words').textContent)
          const button = failure === 'close' ? dom.node('close') : dom.allButtons().find(button => failure === 'tidy' ? button.textContent === words.archiveNow : button.textContent === EN.serveTickNext('Ask two referees'))
          assert.ok(button, failure)
          button.click()
          await dom.settle()
        }
        assert.ok(dom.allButtons().filter(button => button.getAttribute('data-local') === null).every(button => button.disabled), `${lang}: ${failure}`)
        const stuck = dom.allButtons().filter(button => button.getAttribute('data-local') !== null && button.className !== 'answer-send' && !WAITS_FOR_PREVIEW.includes(button.id) && button.disabled)
        assert.deepEqual(stuck.map(button => button.id || button.className), [], `${lang}: ${failure}: local controls stay enabled`)
        assert.equal(dom.node('offline').textContent, line)
        // The line stays in view under the header while the page scrolls, with a rule under it.
        assert.match(html, /#offline\{[^}]*position:sticky;top:0;/)
        assert.match(html, /#offline\{[^}]*border-bottom:1px solid var\(--line\)/)
        if (phone) {
          await phone.redraw(model)
          await phone.settle()
          assert.equal(phone.node('offline').textContent, phoneLines[lang])
        }
        if (failure === 'tick' || failure === 'tidy') assert.notEqual(dom.node('note').textContent, '…')
        const writes = dom.node('offline').textWrites
        const requests = dom.requests.length
        for (const button of dom.allButtons().filter(button => button.getAttribute('data-local') === null)) {
          button.click()
          button.events.click?.()
        }
        await dom.redraw(model)
        await dom.settle()
        assert.equal(dom.node('offline').textWrites, writes, 'repeated failures do not announce the same notice again')
        assert.equal(dom.requests.length, requests, 'offline presses send and queue nothing')
        assert.equal(dom.node('offline').textContent, line)
        assert.ok(!existsSync(join(board.dir, 'grok-ran.json')))
      }
    } finally { await board.close() }
  }
})

test('a page that reaches its server again enables its buttons and clears the line', { timeout: 30_000 }, async () => {
  const board = await page(LIVE_QUESTION)
  try {
    const model = (await board.call('GET', '/api/board')).json().model
    model.asks[0].send = 'send'
    model.asks[0].isSending = true
    const html = (await board.call('GET', `/?t=${board.token}`)).body
    let isReachable = true
    const dom = await pageDom(html, model, { getBoard: async () => {
      if (!isReachable) throw new Error('Synthetic connection refused')
      return { ok: true, json: async () => ({ model, now: 1 }) }
    } })
    const enabled = dom.allButtons().filter(button => !button.disabled).map(button => button.textContent)
    const draft = 'Keep my unsent reply'
    dom.boxes()[0].value = draft
    isReachable = false
    await dom.redraw(model)
    await dom.settle()
    assert.ok(dom.allButtons().filter(button => button.getAttribute('data-local') === null).every(button => button.disabled))
    for (const button of dom.allButtons().filter(button => button.getAttribute('data-local') === null)) button.click()
    isReachable = true
    await dom.redraw(model)
    await dom.settle()
    assert.equal(dom.node('offline').textContent, '')
    assert.deepEqual(dom.allButtons().filter(button => !button.disabled).map(button => button.textContent), enabled)
    assert.equal(dom.boxes()[0].value, draft)
    assert.deepEqual(dom.requests, [], 'recovery never replays offline presses')
  } finally { await board.close() }
})

test('an old page tab keeps its copy buttons working while the board is unreachable', async () => {
  const board = await page(LIVE_QUESTION)
  try {
    const model = (await board.call('GET', '/api/board')).json().model
    const ask = model.asks[0]
    ask.send = 'copy'
    ask.command = 'synthetic command'
    ask.reopen = 'synthetic resume'
    model.stopped[0].resume = 'synthetic row resume'
    const html = (await board.call('GET', `/?t=${board.token}`)).body
    let isReachable = true
    const dom = await pageDom(html, model, { clipboard: true, getBoard: async () => {
      if (!isReachable) throw new Error('Synthetic connection refused')
      return { ok: true, json: async () => ({ model, now: 1 }) }
    } })
    dom.boxes()[0].value = 'Synthetic copied reply'
    isReachable = false
    await dom.redraw(model)
    await dom.settle()
    const local = dom.allButtons().filter(button => button.getAttribute('data-local') !== null)
    assert.ok(local.length >= 6, 'reply, answers, command and both resume buttons are local')
    assert.ok(local.filter(button => button.className !== 'answer-send' && !WAITS_FOR_PREVIEW.includes(button.id)).every(button => !button.disabled), 'local controls enabled')
    assert.ok(dom.allButtons().filter(button => !local.includes(button)).every(button => button.disabled), 'server buttons disabled')
    const choiceSend = local.find(button => button.className === 'answer-send')
    assert.equal(choiceSend.disabled, true, 'copy needs a choice even when offline')
    local.find(button => button.className === 'choice').click()
    assert.equal(choiceSend.disabled, false)
    // The buttons that only open or reveal something work without the server too, but copy nothing.
    for (const button of local.filter(button => button.getAttribute('data-nav') === null)) button.click()
    await dom.settle()
    for (const text of ['Synthetic copied reply', 'synthetic command', 'synthetic resume', 'synthetic row resume', ask.answers[0]]) assert.ok(dom.copied.includes(text), text)
    assert.deepEqual(dom.requests, [])
  } finally { await board.close() }
})

test('a press that finds the board gone keeps the typed reply', async () => {
  const board = await page(LIVE_QUESTION)
  try {
    const model = (await board.call('GET', '/api/board')).json().model
    const html = (await board.call('GET', `/?t=${board.token}`)).body
    for (const mode of ['send', 'connected']) {
      model.asks[0].send = mode
      model.asks[0].delivery = { id: 'synthetic-connection', turn: 'synthetic-turn', agent: 'grok' }
      let isReachable = true
      const dom = await pageDom(html, model, {
        getBoard: async () => {
          if (!isReachable) throw new Error('Synthetic connection refused')
          return { ok: true, json: async () => ({ model, now: 1 }) }
        },
        post: async () => { isReachable = false; throw new Error('Synthetic connection refused') },
      })
      const draft = 'Keep this typed reply'
      dom.boxes()[0].value = draft
      dom.send().click()
      await dom.settle()
      // A send to a connected session tries again every 2 s under the same id, for 30 s, before it says it cannot reach the board (#1843, B3.1, B4).
      const tries = mode === 'connected' ? 15 : 1
      if (mode === 'connected') {
        assert.equal(dom.node('offline').textContent, '', mode)
        for (let left = tries - 1; left > 0; left--) { dom.retrySend(); await dom.settle() }
        assert.equal(dom.requests.length, tries)
        assert.equal(new Set(dom.requests.map(one => one.body.id)).size, 1)
        dom.retrySend()
        await dom.settle()
      }
      assert.equal(dom.boxes()[0].value, draft, mode)
      assert.equal(dom.node('note').textContent, '', mode)
      // The failed press also says so beside its own card, in words the page was given.
      const words = JSON.parse(html.match(/<script[^>]*id="words"[^>]*>([\s\S]*?)<\/script>/)[1])
      // A message that did not go carries Send again and Copy message under its line.
      assert.ok(pageCardResults(dom, model.asks[0].key).some(node => node.textContent.startsWith(mode === 'connected' ? words.statusUnreachable : words.serveOffline)), mode)
      assert.ok(dom.node('offline').textContent.includes('agent-board'))
      assert.equal(dom.requests.length, tries)
      isReachable = true
      await dom.redraw(model)
      await dom.settle()
      assert.equal(dom.boxes()[0].value, draft)
      assert.equal(dom.requests.length, tries, 'recovery never replays the failed reply')
      dom.send().click()
      await dom.settle()
      assert.equal(dom.requests.length, tries + 1, 'an explicit retry is allowed')
    }
    for (const ok of [false, true]) {
      model.asks[0].send = 'send'
      const dom = await pageDom(html, model, { post: async () => ({ ok, json: async () => ({ note: 'Synthetic result' }) }) })
      dom.boxes()[0].value = 'Only clear an accepted reply'
      dom.send().click()
      await dom.settle()
      assert.equal(dom.boxes()[0].value, ok ? '' : 'Only clear an accepted reply')
    }
  } finally { await board.close() }
})

test('a typed answer stays when the same session and question get a new connection, and never moves to another session', async () => {
  const board = await page(LIVE_QUESTION)
  try {
    const model = (await board.call('GET', '/api/board')).json().model
    const html = (await board.call('GET', `/?t=${board.token}`)).body
    const withDelivery = (id, turn, session) => ({
      ...model,
      asks: [{ ...model.asks[0], send: 'connected', session: session || model.asks[0].session, delivery: { id, turn, agent: 'grok' } }],
    })
    const dom = await pageDom(html, withDelivery('synthetic-connection-1', 'synthetic-turn-1'))
    dom.boxes()[0].value = 'blue'
    // The receiver went away and registered again: same session, same question, new connection id and turn.
    await dom.redraw(withDelivery('synthetic-connection-2', 'synthetic-turn-2'))
    assert.equal(dom.boxes()[0].value, 'blue', 'the same session and question keep the draft')
    // The same title under another session starts an empty box, so the text cannot go to that session.
    await dom.redraw(withDelivery('synthetic-connection-3', 'synthetic-turn-3', 'synthetic-other-session'))
    assert.equal(dom.boxes()[0].value, '', 'another session never gets the draft')
  } finally { await board.close() }
})

test('a send still pending when the receiver reconnects clears only the text it sent, and the next send uses the new connection', async () => {
  const board = await page(LIVE_QUESTION)
  try {
    const model = (await board.call('GET', '/api/board')).json().model
    const html = (await board.call('GET', `/?t=${board.token}`)).body
    const withDelivery = (id, turn) => ({
      ...model,
      asks: [{ ...model.asks[0], send: 'connected', delivery: { id, turn, agent: 'grok' } }],
    })
    let answer
    const gate = new Promise(resolve => { answer = resolve })
    const dom = await pageDom(html, withDelivery('synthetic-connection-1', 'synthetic-turn-1'), {
      post: async () => { await gate; return { ok: true, json: async () => ({ ok: true, note: 'Synthetic queued' }) } },
    })
    dom.boxes()[0].value = 'blue'
    dom.send().click()
    await dom.flush()
    await dom.redraw(withDelivery('synthetic-connection-2', 'synthetic-turn-2'))
    assert.equal(dom.boxes()[0].value, 'blue')
    dom.boxes()[0].value = 'green'
    answer()
    await dom.settle()
    assert.equal(dom.boxes()[0].value, 'green', 'words typed after the press are not cleared by the earlier send')
    // The kept words go to the connection drawn now, not the one the box had before.
    dom.send().click()
    await dom.settle()
    assert.equal(dom.requests.at(-1).body.connection, 'synthetic-connection-2')
    assert.equal(dom.requests.at(-1).body.turn, 'synthetic-turn-2')
    assert.equal(dom.requests.at(-1).body.text, 'green')
  } finally { await board.close() }
})

test('a send that ends while the board box holds newer words gives those words to the rail box of the same card, and a redraw keeps them', async () => {
  const board = await page(LIVE_QUESTION)
  try {
    const model = (await board.call('GET', '/api/board')).json().model
    const html = (await board.call('GET', `/?t=${board.token}`)).body
    const connected = { ...model, asks: [{ ...model.asks[0], send: 'connected', delivery: { id: 'synthetic-connection-1', turn: 'synthetic-turn-1', agent: 'grok' } }] }
    let answer
    const gate = new Promise(resolve => { answer = resolve })
    const dom = await pageDom(html, connected, {
      post: async () => { await gate; return { ok: true, json: async () => ({ ok: true, note: 'Synthetic queued' }) } },
    })
    const boardBox = dom.boxes()[0]
    const key = boardBox.getAttribute('data-key')
    assert.ok(key, 'the card draws a reply box with a key')
    // The same card drawn in the detail rail: a second box with the same key.
    const railBox = dom.element('textarea')
    railBox.setAttribute('data-key', key)
    dom.node('detail-rail').appendChild(railBox)
    boardBox.value = 'blue'
    railBox.value = 'blue'
    dom.send().click()
    await dom.flush()
    boardBox.value = 'green'
    answer()
    await dom.settle()
    assert.equal(boardBox.value, 'green', 'words typed after the press stay in the box they were typed in')
    assert.equal(railBox.value, 'green', 'the other box of the card takes the newer words instead of being emptied')
    await dom.redraw(connected)
    assert.equal(dom.boxes()[0].value, 'green', 'the next draw keeps the newer words')
  } finally { await board.close() }
})

test('a reachable file error replaces the offline line and restores the previous button states', async () => {
  const board = await page(LIVE_QUESTION)
  try {
    const model = (await board.call('GET', '/api/board')).json().model
    model.asks[0].send = 'send'
    model.asks[0].isSending = true
    const html = (await board.call('GET', `/?t=${board.token}`)).body
    let state = 'ok'
    const dom = await pageDom(html, model, { getBoard: async () => {
      if (state === 'offline') throw new Error('Synthetic connection refused')
      return { ok: state === 'ok', json: async () => state === 'ok' ? { model, now: 1 } : { note: 'Synthetic file error (EACCES)' } }
    } })
    const enabled = dom.allButtons().filter(button => !button.disabled).map(button => button.textContent)
    state = 'offline'
    await dom.redraw(model)
    await dom.settle()
    state = 'error'
    await dom.redraw(model)
    await dom.settle()
    assert.equal(dom.node('offline').textContent, '')
    assert.equal(dom.node('note').textContent, 'Synthetic file error (EACCES)')
    assert.deepEqual(dom.allButtons().filter(button => !button.disabled).map(button => button.textContent), enabled)
  } finally { await board.close() }
})

test('the page keeps actionable progress delays without connection inventory or native identifiers', async () => {
  const model = { counts: { waiting: 0, active: 0, due: 0, today: 0 }, asks: [], hidden: [], idle: [], stopped: [], groups: [], turns: [], recent: [] }
  for (const lang of ['en', 'zh-TW', 'zh-CN']) {
    const board = await page('', {}, ['--lang', lang])
    try {
      const html = (await board.call('GET', `/?t=${board.token}`)).body
      const s = JSON.parse(html.match(/<script[^>]*id="words"[^>]*>([\s\S]*?)<\/script>/)[1])
      const sessions = [
        { agent: 'codex', status: 'connected', progress: false, receiving: true, session: 'private-native-session', surface: 'Private transport' },
        { agent: 'antigravity', status: 'waiting', progress: false, receiving: true, session: 'private-native-session' },
        { agent: 'opencode', status: 'timed_out', progress: true, receiving: false, session: 'private-native-session' },
      ]
      const dom = await pageDom(html, model, { messaging: { sessions } })
      const shown = dom.node('main').textContent
      assert.ok(shown.includes(s.sessionsWaiting), shown)
      assert.ok(shown.includes(s.sessionsTimedOut), shown)
      assert.match(shown, /Antigravity/)
      assert.doesNotMatch(shown, /codex|receiv|收訊|接收|連線|连接|private-native-session|Private transport/i)
      sessions.splice(0)
      await dom.redraw(model)
      assert.equal(dom.node('main').textContent, '')
      const id = 'AB-11111111-2222-4333-8444-555555555555'
      for (const [reply, expected] of [
        ['ACK ' + id, ''],
        ['ACK ' + id + '  \n  ', ''],
        ['ACK ' + id + '  Review ready.  ', 'Review ready.'],
        ['ACK ' + id + '\n  Review ready.\nKeep both lines.  ', 'Review ready.\nKeep both lines.'],
        ['ACK ' + id + '\r\nreal reply', 'real reply'],
        ['ACKNOWLEDGED x', 'ACKNOWLEDGED x'],
        ['ACK ' + id + 'x', 'ACK ' + id + 'x'],
        ['Review ready.', 'Review ready.'],
      ]) {
        const STRINGS = { en: EN, 'zh-TW': ZH_TW, 'zh-CN': ZH_CN }
        const { rowReceipt } = await sourceBoard()
        const words = STRINGS[lang]
        const { receipt } = rowReceipt('codex', 's1', [{ id, to: 'codex:s1', target: 'synthetic-connection', turn: 'turn-1', from: 'board', text: '', origin: 'local', status: 'acknowledged', reply, error: '', hops: 0, updated: 1, claimed: 1 }], 1, words)
        const read = words.statusRead(expected.replace(/\s+/g, ' ').trim())
        assert.equal(receipt.shown.line, read)
        await dom.redraw({
          ...model,
          asks: [{ key: 'question', project: 'Synthetic', agent: 'codex', text: 'Review the route?', answers: [], canTick: true, receipt }],
          stopped: [{ key: 'task', agent: 'codex', title: 'Review the route', status: '', steps: [], receipt }],
        })
        const lines = []
        const collect = node => {
          if (node.tag === 'p' && String(node.className).split(' ').includes('receipt')) lines.push(node.textContent)
          node.childNodes.forEach(collect)
        }
        collect(dom.node('board'))
        assert.deepEqual(lines, Array(2).fill(read))
        if (!expected.includes(id)) assert.ok(!dom.node('board').textContent.includes(id), dom.node('board').textContent)
        if (reply.startsWith('ACK ' + id) && !expected.startsWith('ACK ')) assert.ok(!dom.node('board').textContent.includes('ACK'), dom.node('board').textContent)
        assert.equal(receipt.reply, reply)
      }
    } finally { await board.close() }
  }
})

test('a reply typed for one session is dropped when the box is redrawn for another session under the same title, and a new reply goes to the session shown', { timeout: 30_000 }, async () => {
  const board = await page('', {}, ['--allow-resume'])
  try {
    const { call, path, rowOf, token } = board
    const html = (await call('GET', `/?t=${token}`, { headers: { 'x-board-token': '' } })).body
    const model = async () => (await call('GET', '/api/board')).json().model
    const first = await model()
    const dom = await pageDom(html, first)
    const [boxA] = dom.boxes()
    boxA.value = 'Synthetic draft meant for session A'
    // The same session drawn again, with a count changed: what is typed stays.
    await dom.redraw({ ...first, counts: { ...first.counts, today: first.counts.today + 1 } })
    assert.equal(dom.boxes()[0].value, 'Synthetic draft meant for session A')
    // Session A leaves and a second session takes the title while the text is still in the box.
    writeFileSync(path, readFileSync(path, 'utf8').replaceAll('b2c3d4e5', 'd4e5f6a7').replaceAll(GROK_ID, '22222222-2222-2222-2222-222222222222'))
    const second = await model()
    await dom.redraw(second)
    const [boxB] = dom.boxes()
    assert.equal(boxB.value, '')
    // Send with nothing in the box sends nothing.
    dom.send().click()
    await dom.flush()
    assert.equal(dom.requests.length, 0)
    // What is typed now goes to the session shown, with the fingerprint of the line shown.
    boxB.value = 'Synthetic reply for session B'
    dom.send().click()
    await dom.flush()
    const row = await rowOf('Pick the cache')
    assert.equal(dom.requests.length, 1)
    assert.deepEqual([dom.requests[0].path, dom.requests[0].body.session, dom.requests[0].body.fp], ['/api/act', 'd4e5f6a7', second.stopped.find(one => one.title === 'Pick the cache').fp])
    const sent = await call('POST', '/api/act', { body: dom.requests[0].body })
    assert.equal(sent.status, 202, sent.body)
    // The agent stand-in answers after a second; the page is not closed while it is on its way.
    for (let tries = 0; tries < 50 && (await call('GET', '/api/board')).json().replies.length === 0; tries++) await new Promise(done => setTimeout(done, 200))
    assert.equal(JSON.parse(readFileSync(join(board.dir, 'grok-ran.json'), 'utf8')).args[1], '22222222-2222-2222-2222-222222222222')
  } finally {
    await board.close()
  }
})

test('--serve --quiet-board prints only the page address lines', { timeout: 40_000 }, async () => {
  const board = serveIn()
  let url = null
  try {
    // A board larger than the host's output cap must not precede the address.
    writeFileSync(board.path, '## Synthetic project\n' + '### Synthetic large task\n- [ ] Work\n'.repeat(5000))
    const first = await board.serve(['--quiet-board', '--idle-minutes', '10'])
    assert.doesNotMatch(first, /http:\/\/127\.0\.0\.1:\d+\/\?t=/)
    const openUrl = board.openUrlOf(first)
    url = board.urlOf(first)
    assert.ok(openUrl && url, first)
    const address = `The board you can click (tick, archive, answer): ${openUrl}`
    assert.equal(first.trim(), address)
    const again = await board.serve(['--quiet-board', '--idle-minutes', '20'])
    assert.doesNotMatch(again, /http:\/\/127\.0\.0\.1:\d+\/\?t=/)
    const againOpenUrl = board.openUrlOf(again)
    assert.ok(againOpenUrl, again)
    assert.equal(new URL(againOpenUrl).origin, new URL(openUrl).origin)
    assert.deepEqual(again.trim().split('\n'), [
      'This board is configured to close after 10 minutes unused. Reopen with agent-board.',
      `The board you can click (tick, archive, answer): ${againOpenUrl}`,
    ])
    writeFileSync(board.path, FILE)
    const ordinary = await board.serve()
    assert.ok(ordinary.includes('The board you can click'), ordinary.slice(0, 200))
    assert.ok(!ordinary.includes('Rate-limit the public endpoints'), 'no text board before the address')
  } finally { await board.end([url]) }
})

test('--serve starts the page in the background once, and the next --serve brings back the same page', { timeout: 40_000 }, async () => {
  // serveIn's end waits for the page's process to exit: Windows keeps the fixture folder busy
  // until then, after the address file is gone.
  const board = serveIn()
  let url = null
  try {
    const first = await board.serve()
    assert.doesNotMatch(first, /http:\/\/127\.0\.0\.1:\d+\/\?t=/)
    const openUrl = board.openUrlOf(first)
    url = board.urlOf(first)
    assert.ok(openUrl && url, first)
    assert.ok(first.trimStart().startsWith('The board you can click'), first)
    assert.equal(JSON.parse(readFileSync(board.served, 'utf8')).url, url)
    const again = await board.serve()
    assert.doesNotMatch(again, /http:\/\/127\.0\.0\.1:\d+\/\?t=/)
    const againOpenUrl = board.openUrlOf(again)
    assert.ok(againOpenUrl, again)
    assert.equal(board.urlOf(again), url, again)
  } finally { await board.end([url]) }
})

test('--serve takes a new port on every start: it saves no port and ignores one in the settings file (#1177)', { timeout: 60_000 }, async () => {
  // A page that came back on the same port would keep its origin, and with it whatever a script on that origin
  // left in the browser, such as a service worker, from one start to the next.
  const board = serveIn()
  const settings = board.path.replace(/\.md$/, '-settings.json')
  const portOf = url => Number(new URL(url).port)
  let first = null
  let second = null
  try {
    first = board.urlOf(await board.serve())
    assert.ok(first)
    const saved = existsSync(settings) ? JSON.parse(readFileSync(settings, 'utf8')) : {}
    assert.equal(saved.port, undefined, 'a start saves no port')
    // Stop the first page but keep the fixture folder: end() would delete it.
    const { port, searchParams } = new URL(first)
    await new Promise(done => {
      const req = request({ host: '127.0.0.1', port, method: 'POST', path: '/api/close', headers: { host: `127.0.0.1:${port}`, 'x-board-token': searchParams.get('t'), 'content-type': 'application/json' } }, res => res.resume().on('end', done))
      req.on('error', done)
      req.end('{}')
    })
    for (let tries = 0; existsSync(board.served) && tries < 50; tries++) await new Promise(done => setTimeout(done, 100))
    writeFileSync(settings, JSON.stringify({ ...saved, port: portOf(first) }))
    second = board.urlOf(await board.serve())
    assert.ok(second)
    assert.notEqual(portOf(second), portOf(first), 'a port in the settings file is not used again')
  } finally { await board.end([first, second].filter(Boolean)) }
})

test('/progress looks for the board script beside a Windows or a POSIX progress path', () => {
  assert.equal(liveBoardScript('C:\\Users\\me\\.claude\\progress.md'), 'C:\\Users\\me\\.claude\\agent-board.mjs')
  assert.equal(liveBoardScript('C:\\Users\\me\\board $sample.md'), 'C:\\Users\\me\\agent-board.mjs')
  assert.equal(liveBoardScript('/home/me/.claude/progress.md'), '/home/me/.claude/agent-board.mjs')
  assert.equal(liveBoardScript('C:/Users/me/.agent-board/progress.md'), 'C:/Users/me/.agent-board/agent-board.mjs')
})

// A zombie has already exited and released its files, but kill(pid, 0) still finds it.
// Unknown state keeps the cleanup waiting rather than deleting a live server's folder.
const isFixtureServerAlive = (pid, {
  probe = one => process.kill(one, 0),
  readStat = one => readFileSync(`/proc/${one}/stat`, 'utf8'),
  platform = process.platform,
} = {}) => {
  try { probe(pid) } catch (error) { return error.code !== 'ESRCH' }
  if (platform !== 'linux') return true
  try {
    const stat = readStat(pid)
    const close = stat.lastIndexOf(')')
    return !stat.startsWith(`${pid} (`) || close < 0 || stat.slice(close + 1, close + 4) !== ' Z '
  }
  catch (error) { return error.code !== 'ENOENT' }
}

// What a fixture server that outlived the cleanup's wait was doing, for the failure's message (#2036). The CI run that
// failed could not be reproduced, so the next one names the cause: the server's state, parent and threads, what each
// close request was answered, how long its address file took to go and whose it is now, and every other process still
// running from the fixture folder. Read on Linux only; elsewhere the message says the process still answers a signal.
const fixtureServerState = (pid, { dir, served, closes, fileGoneMs }, {
  platform = process.platform,
  read = file => readFileSync(file, 'utf8'),
  list = folder => readdirSync(folder),
  execPath = process.execPath,
  home = homedir(),
} = {}) => {
  const parts = [`pid ${pid}`, `close ${closes.join(', ') || 'none sent'}`, `address file ${fileGoneMs === null ? 'still there after 5 s' : `gone ${fileGoneMs} ms after the close`}`]
  try { parts.push(`address file now names pid ${JSON.parse(read(served)).pid}`) } catch {}
  if (platform !== 'linux') return [...parts, 'still answers a signal'].join('; ')
  const field = (status, name) => new RegExp(`^${name}:\\s*(.*)$`, 'm').exec(status)?.[1]?.trim() ?? '?'
  // No real path reaches a log: the fixture folder, the Node binary and the home folder are named, not printed.
  const short = text => [[dir, '<fixture>'], [execPath, 'node'], [home, '~']].reduce((one, [from, to]) => from && from.length > 1 ? one.split(from).join(to) : one, text).replace(/\0/g, ' ').trim().slice(0, 160)
  try {
    const status = read(`/proc/${pid}/status`)
    parts.push(`state ${field(status, 'State')}`, `parent ${field(status, 'PPid')}`, `threads ${field(status, 'Threads')}`)
  } catch (error) { parts.push(`status unreadable (${error.code})`) }
  try { parts.push(`waiting in ${read(`/proc/${pid}/wchan`) || '-'}`) } catch {}
  try {
    // A thread blocked in the kernel keeps the process from exiting, so each thread's state and name is listed.
    parts.push(`thread states ${list(`/proc/${pid}/task`).map(id => {
      try { return `${read(`/proc/${pid}/task/${id}/comm`).trim()}:${read(`/proc/${pid}/task/${id}/stat`).replace(/^.*\) /s, '').slice(0, 1)}` } catch { return `${id}:?` }
    }).join(' ')}`)
  } catch {}
  const others = []
  try {
    for (const id of list('/proc')) {
      if (!/^\d+$/.test(id) || Number(id) === pid) continue
      try {
        const args = read(`/proc/${id}/cmdline`)
        if (!args.includes(dir)) continue
        const status = read(`/proc/${id}/status`)
        others.push(`${id} ${field(status, 'State')} parent ${field(status, 'PPid')}: ${short(args)}`)
      } catch {}
    }
  } catch {}
  try { parts.push(`command ${short(read(`/proc/${pid}/cmdline`))}`) } catch {}
  parts.push(`other fixture processes ${others.length === 0 ? 'none' : others.join(' | ')}`)
  return parts.join('; ')
}

test('a fixture server that outlives the cleanup wait is described by its state, threads and the other fixture processes (#2036)', { skip: process.platform !== 'linux' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'board-serve-state-'))
  const served = join(dir, 'served.json')
  const marker = join(dir, 'held.js')
  writeFileSync(marker, 'setInterval(() => {}, 1000)\n')
  const server = spawn(process.execPath, [marker, '--serve-child'], { stdio: 'ignore' })
  const other = spawn(process.execPath, [marker, '--watch'], { stdio: 'ignore' })
  try {
    for (let tries = 0; tries < 50 && !(existsSync(`/proc/${server.pid}/cmdline`) && readFileSync(`/proc/${server.pid}/cmdline`, 'utf8').includes(dir) && readFileSync(`/proc/${other.pid}/cmdline`, 'utf8').includes(dir)); tries++) await delay(100)
    writeFileSync(served, JSON.stringify({ pid: server.pid }))
    const text = fixtureServerState(server.pid, { dir, served, closes: ['37569 200'], fileGoneMs: null })
    assert.match(text, new RegExp(`^pid ${server.pid}; close 37569 200; address file still there after 5 s; address file now names pid ${server.pid}; `))
    assert.match(text, new RegExp(`; parent ${process.pid}; threads \\d+;`))
    // A child still loading Node from disk may be in disk sleep (D) for a moment, so that state counts too (#2041 review).
    const live = '[RSD] \\((running|sleeping|disk sleep)\\)'
    assert.match(text, new RegExp(`; state ${live};`))
    // The main thread is named after the program file, which is `nodejs` in some Linux packages (#2041 review), or
    // `MainThread` where Node names it itself, as Node 24 on CI's Ubuntu runners does.
    const mainThread = '(?:' + basename(process.execPath).slice(0, 15).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '|MainThread)'
    assert.match(text, new RegExp(`; thread states ${mainThread}:[RSD]( \\S+:[A-Z])*;`))
    assert.match(text, /; command node <fixture>\/held\.js --serve-child;/)
    assert.match(text, new RegExp(`; other fixture processes ${other.pid} ${live} parent ${process.pid}: node <fixture>/held\\.js --watch$`))
    // A Node installed under a home folder (nvm) shows neither its path nor the home folder.
    const synthetic = { '/proc/7/status': 'State:\tS (sleeping)\nPPid:\t1\nThreads:\t3\n', '/proc/7/cmdline': '/home/sample/.nvm/versions/node/v24.0.0/bin/node\0/home/sample/tools/x.js\0' }
    const nvm = fixtureServerState(7, { dir, served: join(dir, 'gone.json'), closes: [], fileGoneMs: 3 }, { platform: 'linux', execPath: '/home/sample/.nvm/versions/node/v24.0.0/bin/node', home: '/home/sample', list: () => [], read: file => { if (file in synthetic) return synthetic[file]; throw Object.assign(new Error('none'), { code: 'ENOENT' }) } })
    assert.match(nvm, /; command node ~\/tools\/x\.js;/)
    assert.doesNotMatch(nvm, /\/home\/sample/)
    assert.doesNotMatch(text, new RegExp(dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    // Off Linux nothing under /proc is read.
    const offLinux = fixtureServerState(42, { dir, served: join(dir, 'gone.json'), closes: [], fileGoneMs: 12 }, { platform: 'win32', read: () => { throw new Error('read') } })
    assert.equal(offLinux, 'pid 42; close none sent; address file gone 12 ms after the close; still answers a signal')
  } finally {
    server.kill()
    other.kill()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('fixture cleanup distinguishes an exited zombie from a running server (#1647)', () => {
  const options = state => ({ platform: 'linux', probe: () => {}, readStat: () => `42 (synthetic ) server) ${state} 1 0 0` })
  assert.equal(isFixtureServerAlive(42, options('Z')), false)
  for (const state of ['R', 'S', 'D', 'T']) assert.equal(isFixtureServerAlive(42, options(state)), true)
  assert.equal(isFixtureServerAlive(42, { platform: 'linux', probe: () => {}, readStat: () => '42 (synthetic ) Z trap) S 1 0 0' }), true)
  assert.equal(isFixtureServerAlive(42, { platform: 'linux', probe: () => {}, readStat: () => '43 (synthetic) Z 1 0 0' }), true)
})

test('fixture cleanup keeps unreadable or unknown process state alive and accepts a vanished process (#1647)', () => {
  const failure = code => Object.assign(new Error('synthetic process state'), { code })
  for (const code of ['EACCES', 'EIO']) {
    assert.equal(isFixtureServerAlive(42, { platform: 'linux', probe: () => {}, readStat: () => { throw failure(code) } }), true)
  }
  for (const text of ['', 'not a process state', '42 (synthetic) ? 1 0 0']) {
    assert.equal(isFixtureServerAlive(42, { platform: 'linux', probe: () => {}, readStat: () => text }), true)
  }
  assert.equal(isFixtureServerAlive(42, { platform: 'linux', probe: () => {}, readStat: () => { throw failure('ENOENT') } }), false)
  assert.equal(isFixtureServerAlive(42, { probe: () => { throw failure('ESRCH') } }), false)
  assert.equal(isFixtureServerAlive(42, { probe: () => { throw failure('EPERM') } }), true)
})

test('fixture cleanup retains native liveness checks outside Linux (#1647)', () => {
  for (const platform of ['win32', 'darwin']) {
    const readStat = () => { throw new Error('must not read procfs on this platform') }
    assert.equal(isFixtureServerAlive(42, { platform, probe: () => {}, readStat }), true)
    assert.equal(isFixtureServerAlive(42, { platform, probe: () => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }) }, readStat }), false)
  }
})

// A synthetic board for --serve runs, with its own folder for running programs.
// Every line the board prints a one-use link on, in every language (#1650, #1970).
const LINK_WORDINGS = wordingsOf(['serveAt', 'boardPageLink', 'boardPageAlreadyOpenLink', 'boardPageLaunchedLink', 'serveBrowserNone'])
const serveIn = () => {
  const dir = mkdtempSync(join(tmpdir(), 'board-serve-'))
  const run = join(dir, 'run')
  mkdirSync(run, { mode: 0o700 })
  if (process.platform === 'win32') mkdirSync(join(run, 'agent-board'))
  const path = join(dir, 'progress.md')
  writeFileSync(path, FILE)
  const script = join(dir, 'agent-board.mjs')
  writeFileSync(script, `globalThis.AGENT_BOARD = ${JSON.stringify({ path, lang: 'en' })}\n${BOARD_SCRIPT}`)
  // Only what Node needs to run on this computer; the home, settings and temp folders are the
  // fixture's own, so a page started here never reads this account's agents or files.
  const home = join(dir, 'home')
  const temp = join(dir, 'tmp')
  mkdirSync(home)
  mkdirSync(temp)
  const machine = ['PATH', 'Path', 'PATHEXT', 'SystemRoot', 'SystemDrive', 'windir', 'ComSpec']
  const env = {
    ...Object.fromEntries(machine.filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]])),
    HOME: home, USERPROFILE: home, APPDATA: join(home, 'AppData', 'Roaming'), LOCALAPPDATA: join(home, 'AppData', 'Local'),
    XDG_CONFIG_HOME: join(home, '.config'), XDG_DATA_HOME: join(home, '.local', 'share'), XDG_CACHE_HOME: join(home, '.cache'),
    TEMP: temp, TMP: temp, TMPDIR: temp,
    CLAUDE_PROGRESS_FILE: '', NO_COLOR: '1', XDG_RUNTIME_DIR: run,
    // A page started here stops once this test process is gone, even after a killed run (#959).
    AGENT_BOARD_TEST_PID: String(process.pid),
  }
  const serve = (extra = []) =>
    new Promise((done, fail) => execFile(process.execPath, [script, '--serve', '--no-open', ...extra], { env, encoding: 'utf8', timeout: 20_000 }, (error, out, err) => {
      if (error) return fail(error)
      // The tests read stdout; stderr holds no link, address or token (#1970).
      try { noAddress({ stdout: '', stderr: err }) } catch (refused) { return fail(refused) }
      done(out)
    }))
  // A start that fails exits 1 (#1292): its output and status, for the tests of that failure.
  const serveFailing = (extra = [], timeout = 20_000) =>
    new Promise(done => execFile(process.execPath, [script, '--serve', '--no-open', ...extra], { env, encoding: 'utf8', timeout }, (error, out, err) => {
      noAddress({ stdout: '', stderr: err })
      done({ status: error ? error.code : 0, out })
    }))
  // The one-use link a run printed, read whole and per stream (#1970): `out` is its stdout, or both
  // streams. null when it printed no address at all; any other address or token fails the test.
  const openUrlOf = (out, options = {}) => {
    const result = typeof out === 'string' ? { stdout: out, stderr: '' } : out
    if (!`${result.stdout}${result.stderr}`.includes('/open/')) {
      noAddress(result)
      return null
    }
    return readPrintedLink(result, { wordings: LINK_WORDINGS, ...options }).link
  }
  const servedRecordUrl = openUrl => {
    const wanted = new URL(openUrl).origin
    try {
      for (const name of readdirSync(run, { recursive: true })) {
        if (!String(name).endsWith('.json')) continue
        try {
          const parsed = JSON.parse(readFileSync(join(run, String(name)), 'utf8'))
          if (typeof parsed.url === 'string' && new URL(parsed.url).origin === wanted) return parsed.url
        } catch {}
      }
    } catch {}
    return null
  }
  const urlOf = (out, options) => {
    const openUrl = openUrlOf(out, options)
    return openUrl ? servedRecordUrl(openUrl) : null
  }
  const served = servedAt(run, path)
  // Closes every page it was given, and the one its address file names when a test could not read
  // the address, and waits for each to take its address file away.
  const end = async urls => {
    const record = existsSync(served) ? JSON.parse(readFileSync(served, 'utf8')) : null
    const pid = record?.pid ?? null
    // What each close was answered, for a failure's message (#2036).
    const closes = []
    for (const url of new Set([...urls, record?.url].filter(Boolean))) {
      const { port, searchParams } = new URL(url)
      await new Promise(done => {
        const req = request({ host: '127.0.0.1', port, method: 'POST', path: '/api/close', headers: { host: `127.0.0.1:${port}`, 'x-board-token': searchParams.get('t'), 'content-type': 'application/json' } }, res => res.resume().on('end', () => { closes.push(`${port} ${res.statusCode}`); done() }))
        req.on('error', error => { closes.push(`${port} ${error.code ?? error.message}`); done() })
        // A page that accepted the connection but never answers must not hold every test's cleanup.
        req.setTimeout(5000, () => req.destroy(new Error('the close request timed out')))
        req.end('{}')
      })
    }
    const closedAt = Date.now()
    for (let tries = 0; existsSync(served) && tries < 50; tries++) await new Promise(done => setTimeout(done, 100))
    const fileGoneMs = existsSync(served) ? null : Date.now() - closedAt
    // Windows can still hold the process's working folder after its address file is
    // removed. Wait for that owned server to exit before deleting the fixture.
    const alive = () => isFixtureServerAlive(pid)
    if (typeof pid === 'number' && pid !== process.pid) {
      for (let tries = 0; alive() && tries < 50; tries++) await new Promise(done => setTimeout(done, 100))
      if (alive()) assert.fail(`the fixture server must exit before cleanup: ${fixtureServerState(pid, { dir, served, closes, fileGoneMs })}`)
    }
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
  return { dir, path, script, env, serve, serveFailing, urlOf, openUrlOf, served, end }
}

// A test that may run out of time writes what it saw so far to stderr just before the test runner
// would cut it off, so a CI log of a timeout still says which phase took the time (#1158).
const phaseLog = (budgetMs, more = () => []) => {
  const began = Date.now()
  const lines = []
  const line = (text, at) => `${String(at - began).padStart(6)} ms  ${text}`
  const mark = text => { lines.push(line(text, Date.now())) }
  // `more` gives lines other processes wrote, each starting with its Date.now(), read when the log is printed.
  const text = () => `phase log:\n${[...lines, ...more().map(entry => line(entry.slice(entry.indexOf(' ') + 1), Number(entry.slice(0, entry.indexOf(' ')))))].sort().join('\n')}`
  const watchdog = setTimeout(() => process.stderr.write(`\n[${budgetMs} ms passed and the test is still running] ${text()}\n`), budgetMs)
  watchdog.unref()
  return { mark, text, end: () => clearTimeout(watchdog) }
}

// Cursor's shell has two extra inheritable pipes as well as stdout and stderr. `mark` takes one line
// per event, so a failure says which pipe stayed open and when the others closed.
// `signal` is the test's own abort signal: a command that never exits is ended with its whole process
// tree when it fires, so the test runner's timeout does not leave the child and its pipes alive (#1439).
let cachedGitBash
const gitBashPath = () => {
  if (cachedGitBash !== undefined) return cachedGitBash
  const found = spawnSync('where.exe', ['bash.exe'], { encoding: 'utf8', windowsHide: true })
  const bash = found.stdout.split(/\r?\n/).find(file => /[\\/]Git[\\/].*[\\/]bash\.exe$/i.test(file))
  assert.ok(bash, 'Git Bash is needed to reproduce Cursor on Windows')
  cachedGitBash = bash
  return bash
}

const defaultKillTree = child => {
  if (process.platform !== 'win32') {
    try { child.kill('SIGKILL') } catch {}
    return Promise.resolve()
  }
  return new Promise(done => {
    execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }, () => done())
  })
}

const cursorShell = async (board, args, env = {}, stop = async () => {}, mark = () => {}, signal, options = {}) => {
  const { setPipeTimer = setTimeout, clearPipeTimer = clearTimeout, killTree = defaultKillTree } = options
  const bash = gitBashPath()
  const child = spawn(bash, ['-c', 'exec "$@"', 'cursor', process.execPath, board.script, ...args], {
    env: { ...board.env, ...env }, stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe', 'ignore'], windowsHide: true,
  })
  mark(`bash ${child.pid} started ${args.join(' ')} through ${bash}`)
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', chunk => { stdout += chunk })
  child.stderr.on('data', chunk => { stderr += chunk })
  const open = new Set(['stdout', 'stderr', 'fd3', 'fd4', 'bash exit'])
  const end = (stream, name) => new Promise((done, fail) => { stream.once('end', () => { open.delete(name); mark(`${name} EOF`); done() }); stream.once('error', fail) })
  const exited = new Promise((done, fail) => {
    child.once('exit', (code, signal) => { open.delete('bash exit'); mark(`bash exit code=${code} signal=${signal}`); done({ code, signal }) })
    child.once('error', fail)
  })
  const closed = [end(child.stdout, 'stdout'), end(child.stderr, 'stderr'), end(child.stdio[3], 'fd3'), end(child.stdio[4], 'fd4')]
  // A pipe that fails while the command is still running is reported below; this only stops it counting as unhandled first.
  for (const pipe of closed) pipe.catch(() => {})
  let timer
  let abort
  let aborted = false
  let killing = Promise.resolve()
  const stopped = new Promise((_, fail) => {
    abort = () => {
      if (aborted) return
      aborted = true
      const stillRunning = child.exitCode === null && child.signalCode === null
      mark(stillRunning ? 'test abort: ending the command' : 'test abort: stopping pipe wait after bash exit')
      if (stillRunning) killing = Promise.resolve(killTree(child))
      fail(new Error("the Cursor shell command was stopped by the test's abort"))
    }
    if (signal?.aborted) abort()
    else signal?.addEventListener('abort', abort, { once: true })
  })
  stopped.catch(() => {})
  try {
    // The #1158 promise is that the pipes close once the command returns, so the 5 seconds count from
    // that exit. How long the command itself takes is not this helper's to limit: the test's own limit
    // and the phase log cover a command that hangs (#1439).
    const result = await Promise.race([exited, stopped])
    await Promise.race([
      Promise.all(closed),
      stopped,
      new Promise((_, fail) => { timer = setPipeTimer(() => fail(new Error(`Cursor stdout, stderr and extra pipes did not all reach EOF in 5 seconds after bash exit; still open: ${[...open].join(', ')}; stdout so far ${JSON.stringify(stdout)}; stderr so far ${JSON.stringify(stderr)}`)), 5000) }),
    ])
    assert.equal(result.code, 0, stderr)
    return { stdout, stderr }
  } catch (error) {
    mark(`cursor shell failed: ${error.message.split('\n')[0]}`)
    await killing.catch(() => {})
    try {
      await stop()
      mark('stop done')
    } catch (cleanupError) {
      mark(`stop failed: ${cleanupError.message.split('\n')[0]}`)
      error.message = `${error.message}; page cleanup failed: ${cleanupError.message}`
      error.cause ??= cleanupError
    }
    throw error
  } finally {
    clearPipeTimer(timer)
    signal?.removeEventListener('abort', abort)
    await killing.catch(() => {})
    if (child.exitCode === null && child.signalCode === null) child.kill()
    child.stdout.destroy()
    child.stderr.destroy()
    child.stdio[3].destroy()
    child.stdio[4].destroy()
    await exited
  }
}

const closeFixturePage = async board => {
  if (!existsSync(board.served)) return
  const { url } = JSON.parse(readFileSync(board.served, 'utf8'))
  const { port, searchParams } = new URL(url)
  await new Promise(done => {
    const req = request({ host: '127.0.0.1', port, method: 'POST', path: '/api/close', headers: { host: `127.0.0.1:${port}`, 'x-board-token': searchParams.get('t'), 'content-type': 'application/json' } }, res => res.resume().on('end', done))
    req.on('error', done)
    // A page that accepted the connection but never answers must not hold the test's cleanup.
    req.setTimeout(5000, () => req.destroy(new Error('the close request timed out')))
    req.end('{}')
  })
}

const processAlive = pid => { try { process.kill(pid, 0); return true } catch { return false } }

// A stand-in browser: a small Windows program built here, so no real browser opens on the tester's
// screen. One program serves every test: the `.mode` file beside each copy says what it does, so a
// run compiles once. Synthetic data only.
// The build starts when this file loads and has no time limit of its own: a cold runner took more
// than 15 s for it, which failed a browser test before any board code ran (#1666). It runs beside
// the tests that come first, and a test that needs it waits on it instead of building it itself
// (#1166: Add-Type starts PowerShell and the compiler in one process and took longer still, so it
// is only the fallback when csc.exe is missing).
const STAND_IN_SOURCE = `using System; using System.IO; using System.Diagnostics; using System.Threading;
public static class Browser { public static void Main() {
  string mode = File.ReadAllText(System.Reflection.Assembly.GetEntryAssembly().Location + ".mode");
  int pid = Process.GetCurrentProcess().Id;
  if (mode == "sleep") { File.WriteAllText(Environment.GetEnvironmentVariable("BOARD_TEST_BROWSER_PID"), pid.ToString()); Thread.Sleep(20000); }
  else { File.AppendAllText(Environment.GetEnvironmentVariable("BOARD_TEST_FAILED_BROWSERS"), pid.ToString() + "\\n"); Environment.Exit(1); }
} }`
const buildStandIn = () => new Promise((done, fail) => {
  const dir = mkdtempSync(join(tmpdir(), 'board-standin-'))
  process.on('exit', () => rmSync(dir, { recursive: true, force: true }))
  const source = join(dir, 'browser.cs')
  const exe = join(dir, 'browser.exe')
  writeFileSync(source, STAND_IN_SOURCE)
  const windows = process.env.SystemRoot ?? 'C:\\Windows'
  const csc = join(windows, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe')
  const finish = (error, output) => error ? fail(new Error(`${error.message}\n${output ?? ''}`.trim())) : done(exe)
  if (existsSync(csc)) {
    execFile(csc, ['/nologo', '/target:winexe', `/out:${exe}`, source], { windowsHide: true }, finish)
  } else {
    const powershell = join(windows, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    execFile(powershell, ['-NoProfile', '-NonInteractive', '-Command', 'Add-Type -Path $env:BOARD_TEST_BROWSER_SOURCE -OutputAssembly $env:BOARD_TEST_BROWSER_EXE -OutputType WindowsApplication'], {
      env: { ...process.env, BOARD_TEST_BROWSER_SOURCE: source, BOARD_TEST_BROWSER_EXE: exe }, windowsHide: true,
    }, finish)
  }
})
const standInBuilt = process.platform === 'win32' ? buildStandIn().then(exe => ({ exe }), error => ({ error })) : undefined
const placeStandIn = async (exe, mode) => {
  const { exe: built, error } = await standInBuilt
  if (error) throw new Error(`the stand-in browser could not be built: ${error.message}`)
  mkdirSync(resolve(exe, '..'), { recursive: true })
  copyFileSync(built, exe)
  writeFileSync(`${exe}.mode`, mode)
}
// Writes its PID for the test and stays up, as a browser window does.
const SLEEPING_BROWSER = 'sleep'
// Notes that it was started, then exits with an error at once, as a browser with no display does.
const FAILING_BROWSER = 'fail'

// Loaded into the `--html` process: notes every PowerShell it starts, with its exit code, time and
// stderr (read here instead of dropped), so a run that lost Cursor's pipes says what its launcher did.
const launchLogPreload = log => `const cp = require('node:child_process')
const fs = require('node:fs')
const note = line => { try { fs.appendFileSync(${JSON.stringify(log)}, Date.now() + ' ' + line + '\\n') } catch {} }
const isPowerShell = file => /(?:^|[\\\\/])powershell(?:\\.exe)?$/i.test(String(file))
const spawn = cp.spawn
cp.spawn = function (file, args, options) {
  if (!isPowerShell(file)) return spawn.apply(this, arguments)
  const stdio = options?.stdio === 'ignore' ? ['ignore', 'ignore', 'pipe'] : options?.stdio
  const child = spawn.call(this, file, args, { ...options, stdio })
  const began = Date.now()
  let err = ''
  child.stderr?.on('data', chunk => { err += chunk })
  note('powershell ' + child.pid + ' started, stdio ' + JSON.stringify(options?.stdio))
  child.once('exit', (code, signal) => note('powershell ' + child.pid + ' exit code=' + code + ' signal=' + signal + ' after ' + (Date.now() - began) + ' ms, stderr ' + JSON.stringify(err.trim().slice(0, 600))))
  return child
}
const execFileSync = cp.execFileSync
cp.execFileSync = function (file) {
  if (!isPowerShell(file)) return execFileSync.apply(this, arguments)
  const began = Date.now()
  try { return execFileSync.apply(this, arguments) } finally { note('powershell execFileSync took ' + (Date.now() - began) + ' ms') }
}
process.on('exit', code => note('--html process ' + process.pid + ' exit ' + code))
require('node:module').syncBuiltinESMExports()
`

// The paths a browser-startup test uses: a Program Files of its own with Edge and Chrome slots, the
// files the stand-ins and the `--html` process write, and the launcher log.
const browserFixture = board => {
  const programs = join(board.dir, 'Programs & Friends')
  return {
    programs,
    edge: join(programs, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    chrome: join(programs, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    marker: join(board.dir, 'browser.pid'),
    failed: join(board.dir, 'failed-browsers.txt'),
    launcher: join(board.dir, 'launcher.pid'),
    launchLog: join(board.dir, 'launch.log'),
    preload: join(board.dir, 'launch-log.cjs'),
  }
}

// Runs `--html` the way Cursor does against the fixture's browsers, with the launcher log loaded into
// the `--html` process; `pid` is the stand-in that stays running, or undefined. Every step is marked.
const htmlThroughCursor = async (board, fixture, log, signal) => {
  writeFileSync(fixture.preload, launchLogPreload(fixture.launchLog))
  writeFileSync(board.script, `import { writeFileSync as recordLauncherPid } from 'node:fs'\nif (process.argv.includes('--html')) recordLauncherPid(${JSON.stringify(fixture.launcher)}, String(process.pid))\n${readFileSync(board.script, 'utf8')}`)
  const served = await board.serve()
  assert.ok(board.urlOf(served), served)
  log.mark(`page served on port ${new URL(board.urlOf(served)).port}`)
  const env = {
    AGENT_BOARD_TEST_PID: '', ProgramFiles: fixture.programs, 'ProgramFiles(x86)': fixture.programs, BOARD_TEST_BROWSER_PID: fixture.marker,
    BOARD_TEST_FAILED_BROWSERS: fixture.failed, NODE_OPTIONS: `--require ${JSON.stringify(fixture.preload)}`,
  }
  let pid
  const stop = async () => {
    if (existsSync(fixture.marker)) {
      pid = Number(readFileSync(fixture.marker, 'utf8'))
      if (processAlive(pid)) process.kill(pid)
      for (let tries = 0; processAlive(pid) && tries < 50; tries++) await delay(100)
    }
    log.mark(`stand-in after the failed run: ${pid === undefined ? 'never started' : `${pid}, ${processAlive(pid) ? 'still alive' : 'stopped'}`}`)
    await closeFixturePage(board)
    await delay(200)
  }
  const result = await cursorShell(board, ['--html'], env, stop, log.mark, signal)
  for (let tries = 0; !existsSync(fixture.marker) && tries < 20; tries++) await delay(100)
  if (existsSync(fixture.marker)) pid = Number(readFileSync(fixture.marker, 'utf8'))
  log.mark(`stand-in ${pid === undefined ? 'never started' : `${pid} started, ${processAlive(pid) ? 'alive' : 'gone'}`}`)
  return { ...result, pid: () => pid }
}

// What the `--html` process's launcher log holds so far, for the phase log.
const readLauncherLines = fixture => existsSync(fixture.launchLog) ? readFileSync(fixture.launchLog, 'utf8').trim().split('\n').filter(Boolean).map(entry => entry.replace(' ', ' launcher: ')) : []

// A log that cannot be read (a failed disk read, a folder in its place) is noted, never thrown: the cleanup
// that follows must run, and the body's own error must stay the one reported.
const launcherLines = fixture => {
  try { return readLauncherLines(fixture) } catch (error) { return [`${Date.now()} launcher log unreadable: ${error.code ?? error.message}`] }
}

// Stops the stand-in and the `--html` process the fixture may have left, then removes the fixture.
const endBrowserFixture = async (board, fixture, log, pid) => {
  if (pid === undefined && existsSync(fixture.marker)) pid = Number(readFileSync(fixture.marker, 'utf8'))
  if (pid && processAlive(pid)) process.kill(pid)
  if (pid) for (let tries = 0; processAlive(pid) && tries < 50; tries++) await delay(100)
  if (pid) assert.ok(!processAlive(pid), 'the stand-in browser must stop before cleanup')
  if (existsSync(fixture.launcher)) {
    const launcherPid = Number(readFileSync(fixture.launcher, 'utf8'))
    if (processAlive(launcherPid)) process.kill(launcherPid)
    for (let tries = 0; processAlive(launcherPid) && tries < 50; tries++) await delay(100)
    log.mark(`--html process ${launcherPid} ${processAlive(launcherPid) ? 'still alive' : 'gone'}`)
    assert.ok(!processAlive(launcherPid), 'the board launcher must stop before cleanup')
  }
  await board.end([])
  log.mark('fixture removed')
}

// Runs a browser-startup test body with the phase log; a failure, in the body or in the cleanup,
// carries the whole log, and the cleanup never hides the body's error.
const browserStartupTest = async (body, signal) => {
  const board = serveIn()
  const fixture = browserFixture(board)
  // The cleanup removes the fixture folder and the launcher log with it, so the lines are read first.
  let launched
  const log = phaseLog(23_000, () => launched ?? launcherLines(fixture))
  let pid
  let failure
  try {
    pid = await body(board, fixture, log, signal)
  } catch (error) {
    failure = error
  } finally {
    log.end()
    launched = launcherLines(fixture)
    try { await endBrowserFixture(board, fixture, log, pid) } catch (error) { log.mark(`cleanup failed: ${error.message.split('\n')[0]}`); failure ??= error }
  }
  if (failure !== undefined) {
    failure.message = `${failure.message}\n${log.text()}`
    throw failure
  }
}

test('Windows server startup releases Cursor pipes while its page stays running', { skip: process.platform !== 'win32', timeout: 25_000 }, async t => {
  const board = serveIn()
  try {
    const result = await cursorShell(board, ['--serve', '--no-open'], {}, () => closeFixturePage(board), () => {}, t.signal)
    assert.ok(board.urlOf(result.stdout), result.stdout)
    const server = JSON.parse(readFileSync(board.served, 'utf8'))
    assert.ok(processAlive(server.pid), 'the page must outlive the caller pipes')
  } finally { await board.end([]) }
})

// The helper times the #1158 promise (pipes close once the command returns), not the runner (#1439).
// A stand-in for the board script is a tiny Node file, run the way Cursor runs the real one.
const fakeBoard = (board, source) => {
  const script = join(board.dir, 'fake-command.mjs')
  writeFileSync(script, source)
  return { ...board, script }
}

test('the Cursor shell helper accepts a command that runs longer than 5 seconds and then returns with its pipes closed', { skip: process.platform !== 'win32', timeout: 25_000 }, async t => {
  const board = serveIn()
  try {
    const marks = []
    const result = await cursorShell(fakeBoard(board, "console.log('done'); setTimeout(() => process.exit(0), 5600)"), [], {}, async () => {}, line => marks.push(line), t.signal)
    assert.equal(result.stdout.trim(), 'done')
    assert.ok(marks.some(line => line.startsWith('bash exit code=0')), marks.join('\n'))
  } finally { await board.end([]) }
})

test('the Cursor shell helper stops a command that never exits when its abort signal fires, ends the whole process and rejects at once', { skip: process.platform !== 'win32', timeout: 15_000 }, async t => {
  const board = serveIn()
  const pidFile = join(board.dir, 'hung.pid')
  const startupHold = join(board.dir, 'startup.hold')
  const controller = new AbortController()
  let pid, run
  const tStart = performance.now()
  let tPidWaitStart = null, tPidFile = null, tAborted = null, tStopped = null
  try {
    // Hold child readiness behind a startup gate and advance the manual clock before releasing it (#1645/#1665 pattern);
    // restoring startup-inclusive wall timing fails against >= 12_500 even on a fast runner, while post-abort stays real time.
    writeFileSync(startupHold, '')
    let clock = 0, since = null
    const now = () => since === null ? clock : clock + performance.now() - since
    const startedAt = now()
    const hung = `import { existsSync, writeFileSync } from 'node:fs'
while (existsSync(${JSON.stringify(startupHold)})) await new Promise(done => setTimeout(done, 25))
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid))
setInterval(() => {}, 1000)`
    run = cursorShell(fakeBoard(board, hung), [], {}, async () => {}, () => {}, controller.signal)
    run.catch(() => {})
    assert.equal(existsSync(pidFile), false, 'child must hold behind startup gate before advancing the clock')
    clock += 12_500
    unlinkSync(startupHold)
    // Exclude where.exe Git Bash lookup and the held startup gate from the 8 s PID wait budget.
    tPidWaitStart = performance.now()
    while (!(existsSync(pidFile) && readFileSync(pidFile, 'utf8')) && performance.now() - tPidWaitStart < 8_000) await delay(25)
    tPidFile = performance.now()
    pid = Number(readFileSync(pidFile, 'utf8'))
    assert.ok(pid > 0 && processAlive(pid), 'the stand-in command must be running before the abort')
    since = performance.now()
    const abortedAt = now()
    controller.abort()
    await assert.rejects(run, /stopped by the test's abort/)
    tAborted = performance.now()
    while (processAlive(pid) && performance.now() - tAborted < 3_000) await delay(25)
    tStopped = performance.now()
    assert.ok(!processAlive(pid), 'the stand-in command must be gone after the abort')
    assert.ok(now() - startedAt >= 12_500, 'forced slow startup must exceed the old 12 s startup-inclusive limit')
    assert.ok(now() - abortedAt < 12_000, 'the abort must end the helper promptly')
  } finally {
    const tEnd = performance.now()
    const waitOrigin = tPidWaitStart ?? tStart
    const pidLabel = tPidFile === null ? `${Math.round(tEnd - waitOrigin)} ms (unfinished)` : `${Math.round(tPidFile - waitOrigin)} ms`
    const abortLabel = tPidFile !== null && tAborted !== null ? `${Math.round(tAborted - tPidFile)} ms` : 'n/a'
    const treeLabel = tAborted !== null && tStopped !== null ? `${Math.round(tStopped - tAborted)} ms` : 'n/a'
    t.diagnostic(`#1673 steps: pid file ${pidLabel}, abort ${abortLabel}, process-tree stop ${treeLabel} (total ${Math.round(tEnd - tStart)} ms)`)
    // Whatever failed above (a pid file that cannot be read, too), release any gate and stop the stand-in before the fixture goes.
    try { if (existsSync(startupHold)) unlinkSync(startupHold) } catch {}
    controller.abort()
    await run?.catch(() => {})
    if (pid && processAlive(pid)) spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true })
    await board.end([])
  }
})

test('the Cursor shell helper still fails, naming the pipe, when a command returns at once and a detached child holds fd3', { skip: process.platform !== 'win32', timeout: 25_000 }, async t => {
  const board = serveIn()
  try {
    const marks = []
    const holder = "import { spawn } from 'node:child_process'\nspawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { detached: true, stdio: 'ignore' }).unref()"
    await assert.rejects(
      () => cursorShell(fakeBoard(board, holder), [], {}, async () => {}, line => marks.push(line), t.signal),
      // Windows lets the detached child inherit every inheritable handle, so fd3 is named among the open pipes and bash exit is not.
      error => /did not all reach EOF in 5 seconds after bash exit; still open: [^;]*fd3[^;]*;/.test(error.message) && !error.message.includes('still open: bash exit') && !/still open: [^;]*bash exit/.test(error.message),
    )
    assert.ok(marks.some(line => line.includes('bash exit code=0')), `bash had already exited: ${marks.join('\n')}`)
  } finally { await board.end([]) }
})

const withFd3Holder = async (board, name, run, { holdFile } = {}) => {
  const holderPidFile = join(board.dir, `${name}.pid`)
  const holdWait = holdFile ? `while (existsSync(${JSON.stringify(holdFile)})) await new Promise(done => setTimeout(done, 25))\n` : ''
  const holder = `import { existsSync, writeFileSync } from 'node:fs'\nimport { spawn } from 'node:child_process'\n${holdWait}const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { detached: true, stdio: 'ignore' })\nwriteFileSync(${JSON.stringify(holderPidFile)}, String(c.pid))\nc.unref()`
  try {
    return await run(fakeBoard(board, holder))
  } finally {
    if (holdFile) try { if (existsSync(holdFile)) unlinkSync(holdFile) } catch {}
    if (existsSync(holderPidFile)) {
      const pid = Number(readFileSync(holderPidFile, 'utf8'))
      if (pid && processAlive(pid)) spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true })
    }
    rmSync(board.served, { recursive: true, force: true })
    await board.end([])
  }
}

test('the Cursor shell helper keeps the open-pipe error naming fd3 when page cleanup also fails (#1451)', { skip: process.platform !== 'win32', timeout: 25_000 }, async t => {
  const board = serveIn()
  writeFileSync(board.served, '{bad json')
  await withFd3Holder(board, 'holder-1451-cleanup', async target => {
    await assert.rejects(
      () => cursorShell(target, [], {}, () => closeFixturePage(board), () => {}, t.signal),
      error => /did not all reach EOF in 5 seconds after bash exit; still open: [^;]*fd3/.test(error.message) && error.message.includes('page cleanup failed:'),
    )
  })
})

test('the Cursor shell helper stops at once on test abort when bash exited with fd3 still open instead of waiting 5 seconds (#1451)', { skip: process.platform !== 'win32', timeout: 15_000 }, async t => {
  const board = serveIn()
  const startupHold = join(board.dir, 'startup-1451.hold')
  writeFileSync(startupHold, '')
  const controller = new AbortController()
  const tStart = performance.now()
  let tBashExit = null, tAbortSent = null, tAborted = null
  let clock = 0, since = null, abortedAt = null
  const now = () => since === null ? clock : clock + performance.now() - since
  const startedAt = now()
  let pipeWaitMs = null, pipeTimerCleared = false, pipeTimerFired = false
  let abortImmediate
  await withFd3Holder(board, 'holder-1451-abort', async target => {
    try {
      const marks = []
      const options = {
        setPipeTimer: (onTimeout, ms) => {
          pipeWaitMs = ms
          const entry = { cleared: false, timer: setTimeout(() => { pipeTimerFired = true; onTimeout() }, ms) }
          // Abort on the check phase right after cursorShell enters the 5 s pipe-wait Promise.race; start wall clock at abort.
          abortImmediate = setImmediate(() => {
            if (!entry.cleared) {
              since = performance.now()
              abortedAt = now()
              tAbortSent = performance.now()
              controller.abort()
            }
          })
          return entry
        },
        clearPipeTimer: entry => {
          if (!entry) return
          entry.cleared = true
          pipeTimerCleared = true
          clearTimeout(entry.timer)
        },
      }
      await assert.rejects(
        () => cursorShell(target, [], {}, async () => {}, line => {
          marks.push(line)
          if (line.startsWith('bash ') && line.includes(' started ')) {
            clock += 4_000
            if (existsSync(startupHold)) unlinkSync(startupHold)
          } else if (line.startsWith('bash exit code=0')) {
            tBashExit = performance.now()
          }
        }, controller.signal, options),
        /stopped by the test's abort/,
      )
      tAborted = performance.now()
      assert.equal(pipeWaitMs, 5000)
      assert.equal(pipeTimerCleared, true)
      assert.equal(pipeTimerFired, false)
      assert.ok(abortedAt !== null && marks.some(line => line.includes('stopping pipe wait after bash exit')), marks.join('\n'))
      assert.ok(now() - startedAt >= 4_000, 'forced slow startup must exceed the old 3.5 s startup-inclusive limit')
      assert.ok(now() - abortedAt < 3_500, 'test abort after bash exit must not wait out the 5 s pipe deadline')
    } finally {
      clearImmediate(abortImmediate)
      const tEnd = performance.now()
      const bashLabel = tBashExit === null ? `${Math.round(tEnd - tStart)} ms (unfinished)` : `${Math.round(tBashExit - tStart)} ms`
      const abortLabel = tAbortSent !== null && tAborted !== null ? `${Math.round(tAborted - tAbortSent)} ms` : 'n/a'
      t.diagnostic(`#1451 steps: bash exit ${bashLabel}, abort ${abortLabel} (total ${Math.round(tEnd - tStart)} ms)`)
      controller.abort()
    }
  }, { holdFile: startupHold })
})

test('the Cursor shell helper does not block the event loop while ending a hung process tree on abort (#1673)', { skip: process.platform !== 'win32', timeout: 15_000 }, async t => {
  const board = serveIn()
  const pidFile = join(board.dir, 'hung-async-kill.pid')
  const controller = new AbortController()
  let pid, run, tickedBeforeKillDone = false, killDone = false, killCalls = 0
  let immediate
  try {
    const hung = `import { writeFileSync } from 'node:fs'
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid))
setInterval(() => {}, 1000)`
    const killTree = child => {
      killCalls += 1
      return defaultKillTree(child).then(() => { killDone = true })
    }
    run = cursorShell(fakeBoard(board, hung), [], {}, async () => {}, () => {}, controller.signal, { killTree })
    run.catch(() => {})
    const began = performance.now()
    while (!(existsSync(pidFile) && readFileSync(pidFile, 'utf8')) && performance.now() - began < 8_000) await delay(25)
    pid = Number(readFileSync(pidFile, 'utf8'))
    assert.ok(pid > 0 && processAlive(pid))
    immediate = setImmediate(() => { tickedBeforeKillDone = !killDone })
    const syncStart = performance.now()
    controller.abort()
    const syncBlockMs = performance.now() - syncStart
    await assert.rejects(run, /stopped by the test's abort/)
    assert.equal(killCalls, 1)
    assert.equal(killDone, true)
    t.diagnostic(`#1673 abort sync time: ${syncBlockMs.toFixed(1)} ms`)
    assert.equal(tickedBeforeKillDone, true, 'abort must not freeze the event loop while taskkill stops the process tree')
    assert.ok(!processAlive(pid), 'the stand-in command must be gone once the helper settles')
  } finally {
    clearImmediate(immediate)
    controller.abort()
    await run?.catch(() => {})
    if (pid && processAlive(pid)) spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true })
    await board.end([])
  }
})

test('a browser startup failure keeps the launcher lines the launcher log held before the cleanup removed it', async () => {
  const line = 'powershell 4242 started, stdio "ignore"'
  await assert.rejects(
    () => browserStartupTest(async (board, fixture) => {
      writeFileSync(fixture.launchLog, `${Date.now()} ${line}\n`)
      throw new Error('the body failed')
    }),
    error => error.message.startsWith('the body failed') && error.message.includes(' launcher: ') && error.message.includes(line),
  )
})

test('a launcher log that cannot be read still lets the browser cleanup run and keeps the body error as the one reported', async () => {
  let dir
  try {
    await assert.rejects(
      () => browserStartupTest(async (board, fixture) => {
        dir = board.dir
        mkdirSync(fixture.launchLog)
        throw new Error('the body failed')
      }),
      error => error.message.startsWith('the body failed') && error.message.includes('launcher log unreadable: EISDIR'),
    )
    assert.ok(!existsSync(dir), 'the cleanup must still remove the fixture folder')
  } finally { if (dir) rmSync(dir, { recursive: true, force: true }) }
})

test('on Windows the page address reaches the shell exactly as served, with no wildcard escaping', { skip: process.platform !== 'win32', timeout: 25_000 }, async () => {
  const board = serveIn()
  const opened = join(board.dir, 'opened.txt')
  const preload = join(board.dir, 'record-open.cjs')
  // The launcher's own PowerShell runs, so its escaping is the real one, but Start-Process is swapped
  // for a function that refuses the app-window browsers and notes the fallback -FilePath: no window
  // opens on the tester's screen.
  const needle = 'Microsoft.PowerShell.Management\\Start-Process'
  const recorder = `function Record-Start { param($FilePath, $ArgumentList, $WorkingDirectory, [switch]$PassThru, $WindowStyle) if ($ArgumentList) { throw 'no app browser' }; [IO.File]::AppendAllText('${opened}', $FilePath + [Environment]::NewLine) }; `
  writeFileSync(preload, `const cp = require('node:child_process')
const spawn = cp.spawn
cp.spawn = function (file, args, options) {
  const at = Array.isArray(args) ? args.indexOf('-EncodedCommand') : -1
  const command = at >= 0 ? Buffer.from(args[at + 1], 'base64').toString('utf16le') : ''
  if (!command.includes(${JSON.stringify(needle)}) || command.includes('--serve-child')) return spawn.apply(this, arguments)
  const copy = [...args]
  copy[at + 1] = Buffer.from(${JSON.stringify(recorder)} + command.split(${JSON.stringify(needle)}).join('Record-Start'), 'utf16le').toString('base64')
  return spawn.call(this, file, copy, options)
}
require('node:module').syncBuiltinESMExports()
`)
  let url = null
  try {
    const env = { ...board.env, AGENT_BOARD_TEST_PID: '', NODE_OPTIONS: `--require ${JSON.stringify(preload)}` }
    const out = await new Promise((done, fail) => execFile(process.execPath, [board.script, '--serve'], { env, encoding: 'utf8', timeout: 20_000 }, (error, stdout, stderr) => (error ? fail(new Error(`${error.message}\n${stdout}\n${stderr}`)) : done(stdout))))
    // The recorder opens no window, so nothing loads the page: the command prints a fresh one-use
    // link, never the page's reusable address.
    assert.doesNotMatch(out, /Opened Agent Board in your browser|\?t=/)
    assert.match(out.trim().split(/\r?\n/).at(-1), /http:\/\/127\.0\.0\.1:\d+\/open\/[\w-]+$/)
    url = JSON.parse(readFileSync(board.served, 'utf8')).url
    const origin = new URL(url).origin
    for (let tries = 0; !existsSync(opened) && tries < 50; tries++) await delay(100)
    // The board opens a one-use link with its one-time approval key after the # (D3, #1318), which it
    // never prints: the origin matches the server, the path is /open/<code>, and nothing gains backticks.
    const recorded = readFileSync(opened, 'utf8').split(/\r?\n/).filter(Boolean)
    assert.equal(recorded.length, 1, `one launch: ${JSON.stringify(recorded)}`)
    assert.match(recorded[0], new RegExp(`^${origin.replace(/\./g, '\\.')}/open/[\\w-]+#k=[\\w-]{32}$`), `the one-use address must not gain backticks: ${recorded[0]}`)
  } finally {
    await board.end(url ? [url] : [])
  }
})

test('a Windows page starts from a folder whose name holds a curly apostrophe, brackets and PowerShell text, and runs none of it', { skip: process.platform !== 'win32', timeout: 25_000 }, async () => {
  const board = serveIn()
  // ’ ends a PowerShell single-quoted string as ' does, and Start-Process reads -WorkingDirectory as a wildcard.
  const folder = join(board.dir, '[x] x’;New-Item -ItemType File -Name injected -Force;#')
  const path = join(folder, 'progress.md')
  const script = join(folder, 'agent-board.mjs')
  const mine = servedAt(join(board.dir, 'run'), path)
  try {
    mkdirSync(folder)
    writeFileSync(path, FILE)
    writeFileSync(script, `globalThis.AGENT_BOARD = ${JSON.stringify({ path, lang: 'en' })}\n${BOARD_SCRIPT}`)
    const out = await new Promise((done, fail) => execFile(process.execPath, [script, '--serve', '--no-open'], { env: board.env, cwd: board.dir, encoding: 'utf8', timeout: 20_000 }, (error, stdout, stderr) => (error ? fail(new Error(`${error.message}\n${stdout}\n${stderr}`)) : done(stdout))))
    assert.ok(board.urlOf(out), out)
    for (const where of [board.dir, folder]) assert.equal(existsSync(join(where, 'injected')), false, 'a folder name never runs as PowerShell code')
  } finally {
    const record = existsSync(mine) ? JSON.parse(readFileSync(mine, 'utf8')) : null
    if (record !== null) {
      spawnSync(process.execPath, [script, '--stop'], { env: board.env, cwd: board.dir, windowsHide: true })
      for (let tries = 0; processAlive(record.pid) && tries < 50; tries++) await delay(100)
    }
    await board.end([])
  }
})

test('Windows browser startup releases Cursor pipes while the browser stays running', { skip: process.platform !== 'win32', timeout: 25_000 }, t => browserStartupTest(async (board, fixture, log, signal) => {
  // The Edge slot holds a file that is not a program, so the launcher has to move on to Chrome.
  mkdirSync(resolve(fixture.edge, '..'), { recursive: true })
  writeFileSync(fixture.edge, 'synthetic invalid executable')
  await placeStandIn(fixture.chrome, SLEEPING_BROWSER)
  log.mark('stand-in browser placed')
  const result = await htmlThroughCursor(board, fixture, log, signal)
  // The stand-in browser starts but never loads the page, so a fresh one-use link comes with it.
  assert.doesNotMatch(result.stdout, /\?t=|Opened Agent Board/)
  assert.match(result.stdout, /A browser window was started\. If none appears, open this one-use link: http:\/\/127\.0\.0\.1:\d+\/open\/[\w-]+/, result.stdout)
  assert.ok(result.pid() !== undefined, `the stand-in browser must start: ${result.stdout} ${result.stderr}`)
  assert.ok(processAlive(result.pid()), 'the browser must outlive the caller pipes')
  return result.pid()
}, t.signal))

test('a Windows browser that exits with an error at once gives way to the next browser, and Cursor pipes are still released', { skip: process.platform !== 'win32', timeout: 25_000 }, t => browserStartupTest(async (board, fixture, log, signal) => {
  // Start-Process returns once the program exists, so a browser that exits with an error right
  // away (no display, no sandbox) would otherwise count as opened and the person would see nothing.
  await placeStandIn(fixture.edge, FAILING_BROWSER)
  await placeStandIn(fixture.chrome, SLEEPING_BROWSER)
  log.mark('stand-in browsers placed')
  const result = await htmlThroughCursor(board, fixture, log, signal)
  // The stand-in browser starts but never loads the page, so a fresh one-use link comes with it.
  assert.doesNotMatch(result.stdout, /\?t=|Opened Agent Board/)
  assert.match(result.stdout, /A browser window was started\. If none appears, open this one-use link: http:\/\/127\.0\.0\.1:\d+\/open\/[\w-]+/, result.stdout)
  assert.ok(existsSync(fixture.failed), 'the failing Edge stand-in must have been tried first')
  assert.equal(readFileSync(fixture.failed, 'utf8').trim().split('\n').length, 1, 'the failing Edge stand-in is tried once')
  assert.ok(result.pid() !== undefined, `the Chrome stand-in must start after Edge failed: ${result.stdout} ${result.stderr}`)
  assert.ok(processAlive(result.pid()), 'the browser must outlive the caller pipes')
  return result.pid()
}, t.signal))

test('Windows page startup times out without leaving its child or ready files', { skip: process.platform !== 'win32', timeout: 25_000 }, async () => {
  const board = serveIn()
  const preload = join(board.dir, 'stall-child.cjs')
  const marker = join(board.dir, 'stalled.pid')
  writeFileSync(preload, `if (process.argv.includes('--serve-child')) { require('node:fs').writeFileSync(${JSON.stringify(marker)}, String(process.pid)); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15000) }\n`)
  board.env.NODE_OPTIONS = `--require ${JSON.stringify(preload)}`
  let pid
  try {
    const began = performance.now()
    const { status, out } = await board.serveFailing()
    const elapsed = performance.now() - began
    assert.ok(elapsed >= 9000 && elapsed < 18000, `startup ended after ${elapsed} ms`)
    assert.equal(out.trim(), EN.serveFailed(EN.serveNotStarted))
    assert.equal(status, 1, 'no page started, so the command exits 1 (#1292)')
    assert.ok(existsSync(marker), 'the child must start before the timeout')
    pid = Number(readFileSync(marker, 'utf8'))
    for (let tries = 0; processAlive(pid) && tries < 50; tries++) await delay(100)
    assert.ok(!processAlive(pid), 'the timed-out child must stop')
    assert.ok(!readdirSync(resolve(board.served, '..')).some(name => name.startsWith('.agent-board-ready-')), 'startup files must be removed')
  } finally {
    if (pid === undefined && existsSync(marker)) pid = Number(readFileSync(marker, 'utf8'))
    if (pid && processAlive(pid)) process.kill(pid)
    if (pid) for (let tries = 0; processAlive(pid) && tries < 50; tries++) await delay(100)
    await board.end([])
  }
})
test('a --serve on a busy --port says why and what to try in all languages (#1295)', { timeout: 25_000 }, async () => {
  const strings = { en: EN, 'zh-TW': ZH_TW, 'zh-CN': ZH_CN }
  const blocker = createNetServer()
  await new Promise((done, fail) => {
    blocker.once('error', fail)
    blocker.listen(0, '127.0.0.1', done)
  })
  const busyPort = blocker.address().port
  const board = serveIn()
  try {
    for (const [lang, locale] of Object.entries(strings)) {
      const began = performance.now()
      const { status, out } = await board.serveFailing(['--lang', lang, '--port', String(busyPort)])
      const elapsed = performance.now() - began
      assert.equal(status, 1, 'busy --port exits 1 (#1295)')
      assert.ok(elapsed < 10_000, `busy --port must fail quickly without 20s retry (${elapsed}ms)`)
      assert.equal(out.trim().split('\n').at(-1), locale.serveFailed(locale.servePortInUse(busyPort)))
      assert.ok(!out.includes('--serve'), 'busy --port failure gives no instructions for an existing page')
      assert.ok(!out.includes('http://127.0.0.1:'), 'no page address was created')
      assert.ok(locale.servePortDenied(80).includes('--port'), 'permission denied message names a next step')
    }
  } finally {
    await new Promise(done => blocker.close(() => done()))
    await board.end([])
  }
})
test('a page a test started stops by itself once that test process is gone, and opens no window (#959)', async () => {
  const board = serveIn()
  // Stands in for a test run that is killed before it can close its page.
  const tester = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true })
  const alive = pid => { try { process.kill(pid, 0); return true } catch { return false } }
  let pid = null
  try {
    const out = await new Promise((done, fail) => execFile(process.execPath, [board.script, '--serve'], { env: { ...board.env, AGENT_BOARD_TEST_PID: String(tester.pid) }, encoding: 'utf8', timeout: 20_000 }, (error, text) => (error ? fail(error) : done(text))))
    assert.ok(board.urlOf(out), out)
    assert.doesNotMatch(out, /Opened Agent Board/)
    pid = JSON.parse(readFileSync(board.served, 'utf8')).pid
    assert.ok(alive(pid))
    tester.kill()
    for (let tries = 0; alive(pid) && tries < 100; tries++) await new Promise(done => setTimeout(done, 100))
    assert.equal(alive(pid), false, 'the page must stop once the test process is gone')
    assert.equal(existsSync(board.served), false)
  } finally {
    if (alive(tester.pid)) tester.kill()
    await board.end([])
  }
})

test('the board command picks text, the terminal board or the page from where it runs', () => {
  assert.equal(pickSurface({ isTty: false, env: {} }), 'page')
  assert.equal(pickSurface({ isTty: false, platform: 'win32', env: {} }), 'page')
  assert.equal(pickSurface({ isTty: false, platform: 'darwin', env: {} }), 'page')
  assert.equal(pickSurface({ isTty: false, platform: 'linux', env: { DISPLAY: ':0' } }), 'page')

  assert.equal(pickSurface({ isTty: true, platform: 'win32', env: { CI: 'true' } }), 'text')
  assert.equal(pickSurface({ isTty: true, platform: 'darwin', env: { CI: '1' } }), 'text')
  assert.equal(pickSurface({ isTty: true, platform: 'linux', env: { CI: 'true', DISPLAY: ':0' } }), 'text')

  for (const name of AGENT_ENV_VARS) {
    assert.equal(pickSurface({ isTty: true, platform: 'win32', env: { [name]: '1' } }), 'page', `${name} should pick the page`)
    assert.equal(pickSurface({ isTty: true, platform: 'darwin', env: { [name]: '1' } }), 'page', `${name} should pick the page`)
    assert.equal(pickSurface({ isTty: true, platform: 'linux', env: { [name]: '1', DISPLAY: ':0' } }), 'page', `${name} should pick the page`)
    assert.equal(pickSurface({ isTty: true, platform: 'linux', env: { [name]: '1', SSH_CONNECTION: '192.168.1.1 1234 192.168.1.2 22' } }), 'page', `${name} inside an agent session should pick the page over SSH`)
    assert.equal(pickSurface({ isTty: true, platform: 'linux', env: { [name]: '1' } }), 'page', `${name} inside an agent session should pick the page without a display`)
  }

  // Config/home folder variables set in a person's own profile do not count as inside an agent (#1283).
  for (const name of ['OPENCODE_CONFIG_DIR', 'HERMES_HOME', 'MUSE_HOME', 'OPENCLAW_STATE_DIR', 'DSH_HOME', 'DEEPSEEK_HOME', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'GROK_HOME']) {
    for (const platform of ['win32', 'darwin', 'linux']) {
      assert.equal(pickSurface({ isTty: true, platform, env: { [name]: '/tmp/own-config', SSH_CONNECTION: '192.168.1.1 1234 192.168.1.2 22' } }), 'terminal', `${name} over SSH_CONNECTION should open the terminal board`)
      assert.equal(pickSurface({ isTty: true, platform, env: { [name]: '/tmp/own-config', SSH_TTY: '/dev/pts/1' } }), 'terminal', `${name} over SSH_TTY should open the terminal board`)
    }
    assert.equal(pickSurface({ isTty: true, platform: 'linux', env: { [name]: '/tmp/own-config' } }), 'terminal', `${name} on headless Linux should open the terminal board`)
    assert.equal(pickSurface({ isTty: true, platform: 'win32', env: { [name]: '/tmp/own-config' } }), 'page', `${name} on desktop win32 should open the page`)
    assert.equal(pickSurface({ isTty: true, platform: 'darwin', env: { [name]: '/tmp/own-config' } }), 'page', `${name} on desktop darwin should open the page`)
    assert.equal(pickSurface({ isTty: true, platform: 'linux', env: { [name]: '/tmp/own-config', DISPLAY: ':0' } }), 'page', `${name} on Linux with DISPLAY should open the page`)
    // Row 3: non-TTY over SSH keeps the page branch even when config-folder vars are set.
    assert.equal(pickSurface({ isTty: false, platform: 'linux', env: { [name]: '/tmp/own-config', SSH_CONNECTION: '192.168.1.1 1234 192.168.1.2 22' } }), 'page', `${name} non-TTY over SSH should pick the page`)
  }
  // Row 2: active session var alongside a config-folder var over SSH still picks page.
  assert.equal(pickSurface({ isTty: true, platform: 'linux', env: { CLAUDECODE: '1', OPENCODE_CONFIG_DIR: '/tmp/own-config', SSH_CONNECTION: '192.168.1.1 1234 192.168.1.2 22' } }), 'page')
  // Row 8: CI wins over SSH + session + config-folder vars.
  assert.equal(pickSurface({ isTty: true, platform: 'linux', env: { CI: '1', CLAUDECODE: '1', OPENCODE_CONFIG_DIR: '/tmp/own-config', SSH_CONNECTION: '192.168.1.1 1234 192.168.1.2 22' } }), 'text')
  // Row 9: empty, '0', and 'false' values are treated as unset over SSH.
  for (const blank of ['', '0', 'false']) {
    assert.equal(pickSurface({ isTty: true, platform: 'linux', env: { CLAUDECODE: blank, OPENCODE_CONFIG_DIR: blank, SSH_CONNECTION: '192.168.1.1 1234 192.168.1.2 22' } }), 'terminal')
  }
  // Row 10: all three README copies match the new SSH config-folder rule (#1283).
  for (const [file, ...stale] of [
    ['README.md', "unless an agent's setting", 'active agent sessions open the page'],
    ['README.zh-TW.md', '就開網頁', '在作用中的 agent 對話內則開網頁'],
    ['README.zh-CN.md', '就开网页', '在活动 agent 会话内则开网页'],
  ]) {
    const line = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8').split(/\r?\n/).find(one => one.includes('`npx @wenyuchiou/agent-board`') && one.startsWith('|')) ?? ''
    assert.ok(line.includes('HERMES_HOME') && line.includes('OPENCODE_CONFIG_DIR') && line.includes('AGENT_BOARD_AGENT') && stale.every(bad => !line.includes(bad)), `${file} SSH terminal row should reflect #1283`)
  }

  for (const platform of ['win32', 'darwin', 'linux']) {
    assert.equal(pickSurface({ isTty: true, platform, env: { SSH_CONNECTION: '192.168.1.1 1234 192.168.1.2 22' } }), 'terminal')
    assert.equal(pickSurface({ isTty: true, platform, env: { SSH_TTY: '/dev/pts/1' } }), 'terminal')
  }

  assert.equal(pickSurface({ isTty: true, platform: 'linux', env: {} }), 'terminal')
  assert.equal(pickSurface({ isTty: true, platform: 'linux', env: { DISPLAY: '', WAYLAND_DISPLAY: '' } }), 'terminal')

  assert.equal(pickSurface({ isTty: true, platform: 'win32', env: {} }), 'page')
  assert.equal(pickSurface({ isTty: true, platform: 'darwin', env: {} }), 'page')
  assert.equal(pickSurface({ isTty: true, platform: 'linux', env: { DISPLAY: ':0' } }), 'page')
  assert.equal(pickSurface({ isTty: true, platform: 'linux', env: { WAYLAND_DISPLAY: 'wayland-0' } }), 'page')
})

test('over SSH, in a terminal with no browser, plain agent-board runs the live terminal board as a real process (#810)', { timeout: 30_000 }, async () => {
  const board = serveIn()
  let child
  try {
    const shim = join(board.dir, 'ssh-terminal-shim.cjs')
    // A terminal on both ends, with no display and no BROWSER, as an SSH login has.
    writeFileSync(shim, 'process.stdout.isTTY = true; process.stdin.isTTY = true; process.stdin.setRawMode = () => process.stdin;\n')
    const env = { ...board.env, SSH_CONNECTION: '203.0.113.5 50000 203.0.113.9 22', SSH_TTY: '/dev/pts/0', CI: '' }
    for (const name of ['DISPLAY', 'WAYLAND_DISPLAY', 'BROWSER']) delete env[name]
    child = spawn(process.execPath, ['--require', shim, board.script], { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    let out = ''
    child.stdout.on('data', chunk => { out += chunk })
    for (let tries = 0; tries < 150 && !(out.includes('\u001b[?1049h') && out.includes('Forward port')); tries++) await new Promise(done => setTimeout(done, 100))
    assert.ok(out.startsWith('\u001b[?1049h'), `it draws on the alternate screen like --watch: ${JSON.stringify(out.slice(0, 80))}`)
    assert.ok(out.includes('Rate-limit the public endpoints'), 'the live board shows the work')
    assert.ok(out.includes('Forward port to open the page'), 'the page is offered through a forwarded port, not opened')
    assert.doesNotMatch(out, /Opened Agent Board|window opened/i)
    assert.equal(child.exitCode, null, 'the live board keeps running')
  } finally {
    if (child && child.exitCode === null) child.kill()
    await board.end([])
  }
})

test('over SSH inside an agent session, plain agent-board opens the page and says how to forward its port (#1283)', { timeout: 40_000 }, async () => {
  for (const name of ['HERMES_SESSION_ID', 'OPENCODE']) {
    const board = serveIn()
    let url = null
    try {
      const shim = join(board.dir, 'ssh-page-shim.cjs')
      writeFileSync(shim, 'process.stdout.isTTY = true; process.stdin.isTTY = true; process.stdin.setRawMode = () => process.stdin;\n')
      // Inside an actual agent session over SSH, plain agent-board opens the page with the forwarding hint.
      const env = { ...board.env, SSH_CONNECTION: '203.0.113.5 50000 203.0.113.9 22', SSH_TTY: '/dev/pts/0', CI: '', [name]: '1' }
      for (const key of ['DISPLAY', 'WAYLAND_DISPLAY', 'BROWSER']) delete env[key]
      const ran = await new Promise((done, fail) => {
        execFile(process.execPath, ['--require', shim, board.script], { env, encoding: 'utf8', timeout: 20_000 }, (error, stdout, stderr) => (error ? fail(error) : done({ stdout, stderr })))
      })
      // Over SSH the forward note names the link, then the link stands alone on the last line.
      const sshRead = host => ({ wordings: [EN.boardPageLink], copies: { stdout: 2, stderr: 0 }, notes: [link => EN.serveSshHint(Number(new URL(link).port), host, link)] })
      const openUrl = board.openUrlOf(ran, sshRead('203.0.113.9'))
      url = board.urlOf(ran, sshRead('203.0.113.9'))
      const out = ran.stdout
      assert.ok(openUrl && url, `${name}: the page's address is printed: ${JSON.stringify(out)}`)
      const port = Number(new URL(openUrl).port)
      const lines = out.trim().split('\n')
      assert.equal(lines.at(-1), openUrl, `${name}: the address stays the last line`)
      assert.equal(lines.at(-2), EN.serveSshHint(port, '203.0.113.9', openUrl), `${name}: the line before it says how to forward the port`)
      assert.doesNotMatch(out, /\u001b\[\?1049h|Opened Agent Board|No browser found/, `${name}: no terminal board, no window, no browser note`)
      const runAgain = extra => new Promise((done, fail) => {
        execFile(process.execPath, ['--require', shim, board.script], { env: { ...env, ...extra }, encoding: 'utf8', timeout: 20_000 }, (error, stdout, stderr) => (error ? fail(error) : done({ stdout, stderr })))
      })
      // An SSH server on another port: the command must name it, or the forward reaches port 22.
      const otherRun = await runAgain({ SSH_CONNECTION: '203.0.113.5 50000 203.0.113.9 2222' })
      const otherOpenUrl = board.openUrlOf(otherRun, sshRead('-p 2222 203.0.113.9'))
      const otherOut = otherRun.stdout
      const other = otherOut.trim().split('\n')
      assert.ok(otherOpenUrl && other.at(-1) === otherOpenUrl, otherOut)
      assert.equal(other.at(-2), EN.serveSshHint(port, '-p 2222 203.0.113.9', otherOpenUrl), `${name}: the SSH port is named`)
      // A page already open somewhere on the remote computer: the person here still needs the forward.
      await fetch(openUrl)
      const openRun = await runAgain({})
      const sshOpenUrl = board.openUrlOf(openRun, sshRead('203.0.113.9'))
      const openOut = openRun.stdout
      assert.ok(sshOpenUrl && new URL(sshOpenUrl).origin === new URL(openUrl).origin, openOut)
      const open = openOut.trim().split('\n')
      assert.equal(open.at(-1), sshOpenUrl, `${name}: over SSH the second run still ends with a fresh one-use link`)
      assert.equal(openOut.includes(EN.boardPageAlreadyOpen), false, openOut)
      assert.equal(open.at(-2), EN.serveSshHint(port, '203.0.113.9', sshOpenUrl), `${name}: the forward is still offered`)
      // The terminal board's `o` keeps its note to the address alone, so no two addresses run together.
      const keys = spawnSync(process.execPath, [board.script, '--keys', 'o', '--no-open'], { env, encoding: 'utf8', timeout: 20_000, windowsHide: true })
      assert.equal(keys.status, 0, keys.stderr)
      assert.doesNotMatch(keys.stdout, /http:\/\/127\.0\.0\.1:\d+\/\?t=/)
      // The terminal board wraps the forward note at its 80 columns, before "open <link>".
      const wrapped = link => EN.serveSshHint(Number(new URL(link).port), '203.0.113.9', link).split(/ (?=open http)/)
      const keysOpen = board.openUrlOf(keys, { wordings: [link => wrapped(link)[1]], notes: [link => wrapped(link)[0]] })
      assert.ok(keysOpen && new URL(keysOpen).origin === new URL(openUrl).origin, keys.stdout)
      assert.doesNotMatch(keys.stdout, /\/open\/[\w-]+(?:http|Forward)/, `${name}: the address is not joined to another line`)
    } finally { await board.end([url]) }
  }
})

test('over SSH with a config folder variable set, plain agent-board runs the live terminal board (#1283)', { timeout: 40_000 }, async () => {
  for (const name of ['OPENCODE_CONFIG_DIR', 'HERMES_HOME']) {
    const board = serveIn()
    let child
    let runningUrl = null
    try {
      const shim = join(board.dir, 'ssh-terminal-config-shim.cjs')
      writeFileSync(shim, 'process.stdout.isTTY = true; process.stdin.isTTY = true; process.stdin.setRawMode = () => process.stdin;\n')
      // Row 6: when a page is already running, bare SSH launch reuses its port in the ssh -L hint.
      if (name === 'OPENCODE_CONFIG_DIR') {
        runningUrl = board.urlOf(await board.serve(['--quiet-board']))
        assert.ok(runningUrl, 'pre-started board URL exists')
      }
      const env = { ...board.env, SSH_CONNECTION: '203.0.113.5 50000 203.0.113.9 22', SSH_TTY: '/dev/pts/0', CI: '', [name]: join(board.dir, 'own-config') }
      for (const key of ['DISPLAY', 'WAYLAND_DISPLAY', 'BROWSER']) delete env[key]
      child = spawn(process.execPath, ['--require', shim, board.script], { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
      let out = ''
      child.stdout.on('data', chunk => { out += chunk })
      for (let tries = 0; tries < 150 && !(out.includes('\u001b[?1049h') && out.includes('Forward port')); tries++) await new Promise(done => setTimeout(done, 100))
      assert.ok(out.startsWith('\u001b[?1049h'), `${name}: draws the live terminal board instead of printing an address: ${JSON.stringify(out.slice(0, 80))}`)
      assert.ok(out.includes('Rate-limit the public endpoints'), `${name}: live board shows tasks`)
      assert.ok(out.includes('Forward port to open the page'), `${name}: offers port forward hint in terminal board`)
      if (runningUrl !== null) {
        assert.ok(out.includes(`ssh -L ${new URL(runningUrl).port}:127.0.0.1:${new URL(runningUrl).port}`), `${name}: reuses running page port`)
        assert.equal(board.urlOf(await board.serve(['--quiet-board'])), runningUrl, `${name}: no second server started`)
        assert.equal((await fetch(runningUrl)).ok, true, `${name}: existing server stays alive`)
      }
      assert.doesNotMatch(out, /Opened Agent Board|window opened/i)
      assert.equal(child.exitCode, null, `${name}: live terminal board keeps running`)
      // Row 7: explicit surface flags (--json, --status, --print, --html --no-open, --watch) behave identically with config-folder vars under SSH+TTY.
      if (name === 'OPENCODE_CONFIG_DIR') {
        const runFlag = (flagArgs, extraEnv = {}) => new Promise((done, fail) => execFile(process.execPath, ['--require', shim, board.script, ...flagArgs], { env: { ...env, ...extraEnv }, encoding: 'utf8', timeout: 20_000 }, (err, stdout, stderr) => (err ? fail(err) : done({ stdout, stderr }))))
        const jsonOut = (await runFlag(['--json'])).stdout
        assert.doesNotMatch(jsonOut, /\u001b\[\?1049h/)
        assert.doesNotThrow(() => JSON.parse(jsonOut))
        const statusOut = (await runFlag(['--status'])).stdout
        assert.doesNotMatch(statusOut, /\u001b\[\?1049h/)
        assert.ok(statusOut.trim().length > 0)
        const printOut = (await runFlag(['--print'])).stdout
        assert.doesNotMatch(printOut, /\u001b\[\?1049h/)
        assert.ok(printOut.includes('Rate-limit the public endpoints'))
        const htmlRan = await runFlag(['--html', '--no-open'])
        assert.doesNotMatch(htmlRan.stdout, /\u001b\[\?1049h/)
        const sshRead = host => ({ wordings: [EN.boardPageLink], copies: { stdout: 2, stderr: 0 }, notes: [link => EN.serveSshHint(Number(new URL(link).port), host, link)] })
        assert.equal(board.urlOf(htmlRan, sshRead('203.0.113.9')), runningUrl)
        let watchChild
        try {
          watchChild = spawn(process.execPath, ['--require', shim, board.script, '--watch'], { env: { ...env, CLAUDECODE: '1' }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
          let watchOut = ''
          watchChild.stdout.on('data', chunk => { watchOut += chunk })
          for (let tries = 0; tries < 150 && !watchOut.includes('\u001b[?1049h'); tries++) await new Promise(done => setTimeout(done, 100))
          assert.ok(watchOut.startsWith('\u001b[?1049h'), `--watch overrides SSH+session page mode: ${JSON.stringify(watchOut.slice(0, 80))}`)
        } finally {
          if (watchChild && watchChild.exitCode === null) watchChild.kill()
        }
      }
    } finally {
      if (child && child.exitCode === null) child.kill()
      await board.end(runningUrl === null ? [] : [runningUrl])
    }
  }
})

test('a second agent-board reuses the running board server and prints a fresh one-use link', { timeout: 40_000 }, async () => {
  const board = serveIn()
  const urls = []
  try {
    const ttyShim = join(board.dir, 'tty-shim.cjs')
    writeFileSync(ttyShim, 'process.stdout.isTTY = true; process.stdin.isTTY = true;\n')
    const runBoard = (args = []) => new Promise((done, fail) => {
      execFile(process.execPath, ['--require', ttyShim, board.script, '--no-open', ...args], { env: { ...board.env, DISPLAY: ':0' }, encoding: 'utf8', timeout: 20_000 }, (error, out) => (error ? fail(error) : done(out)))
    })

    const first = await runBoard()
    const open1 = board.openUrlOf(first)
    const url1 = board.urlOf(first)
    assert.ok(open1 && url1, 'first run should output address')
    assert.doesNotMatch(first, /\?t=/)
    urls.push(url1)
    assert.equal(first.trim(), open1)

    const second = await runBoard()
    const open2 = board.openUrlOf(second)
    const url2 = board.urlOf(second)
    assert.ok(open2 && url2, 'second run should output address')
    assert.doesNotMatch(second, /\?t=/)
    urls.push(url2)
    assert.equal(url1, url2, 'second run must reuse the same server')
    assert.notEqual(open1, open2, 'each run mints a distinct one-use open link')
    assert.equal(second.trim(), open2)
  } finally {
    await board.end(urls)
  }
})

test('agent-board stop stops this file\'s page and says so, and says when none is running', { timeout: 40_000 }, async () => {
  const board = serveIn()
  try {
    const stopCmd = () => new Promise((done, fail) => {
      execFile(process.execPath, [board.script, 'stop'], { env: board.env, encoding: 'utf8', timeout: 20_000 }, (error, out) => (error ? fail(error) : done(out)))
    })
    const none = await stopCmd()
    assert.equal(none.trim(), EN.serveNoneRunning)

    const started = await board.serve()
    const url = board.urlOf(started)
    assert.ok(url, 'server must be running')

    const stopped = await stopCmd()
    assert.equal(stopped.trim(), EN.serveStopped)

    const noneAgain = await stopCmd()
    assert.equal(noneAgain.trim(), EN.serveNoneRunning)
  } finally {
    await board.end([])
  }
})

test('agent-board stop with a Send to Codex switch stops this file\'s page whatever it was started with, and says so (#318)', { timeout: 60_000 }, async () => {
  const board = serveIn()
  const stopCmd = (...extra) => new Promise((done, fail) => {
    execFile(process.execPath, [board.script, 'stop', ...extra], { env: board.env, encoding: 'utf8', timeout: 20_000 }, (error, out) => (error ? fail(error) : done(out)))
  })
  try {
    // A page with Send to Codex on (the default): `stop --no-codex-send` stops it and says it stopped, not that none was running.
    assert.ok(board.urlOf(await board.serve(['--quiet-board'])))
    assert.equal((await stopCmd('--no-codex-send')).trim(), EN.serveStopped)
    assert.equal((await stopCmd()).trim(), EN.serveNoneRunning)
    // A page with it off: `stop --codex-send` stops it the same way.
    assert.ok(board.urlOf(await board.serve(['--quiet-board', '--no-codex-send'])))
    assert.equal((await stopCmd('--codex-send')).trim(), EN.serveStopped)
    assert.equal((await stopCmd()).trim(), EN.serveNoneRunning)
  } finally {
    await board.end([])
  }
})

test('stop says the board page did not stop and exits 1 when the page refuses to close', { timeout: 40_000 }, async () => {
  const board = serveIn()
  const requests = []
  const rawScript = readFileSync(board.script, 'utf8')
  const cut = rawScript.indexOf('\n')
  const built = createHash('sha256').update((rawScript.startsWith('globalThis.AGENT_BOARD = ') ? (cut >= 0 ? rawScript.slice(cut + 1) : '') : rawScript).replace(/\r\n/g, '\n')).digest('hex')
  const fake = createServer((req, res) => {
    requests.push([req.method, req.url, req.headers['x-board-token']])
    if (req.url === '/api/ping') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ path: board.path, built, allowResume: false }))
    } else if (req.url === '/api/close') {
      res.writeHead(409)
      res.end()
    } else {
      res.writeHead(404)
      res.end()
    }
  })
  try {
    await new Promise(done => fake.listen(0, '127.0.0.1', done))
    const { port } = fake.address()
    const url = `http://127.0.0.1:${port}/?t=synthetic-busy`
    const address = JSON.stringify({ pid: process.pid, port, url, path: board.path, built })
    addressFixture(board.served, address)
    const result = await new Promise(done => {
      execFile(process.execPath, [board.script, 'stop'], { env: board.env, encoding: 'utf8', timeout: 20_000 }, (error, stdout, stderr) => {
        done({ code: error?.code ?? 0, stdout, stderr })
      })
    })
    assert.deepEqual(requests, [['GET', '/api/ping', 'synthetic-busy'], ['POST', '/api/close', 'synthetic-busy']])
    assert.equal(result.code, 1, result.stderr)
    assert.equal(result.stdout.trim(), 'The board page did not stop; it may be sending a reply. Run stop again in a moment.')
    assert.ok(!result.stdout.includes('Stopped the board page.'))
    assert.equal(readFileSync(board.served, 'utf8'), address)
  } finally {
    if (fake.listening) await new Promise(done => fake.close(done))
    await fs.promises.rm(board.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('the SSH hint links to the page with its token', () => {
  const port = 43210
  const host = 'board.example'
  const url = `http://127.0.0.1:${port}/?t=synthetic-ssh-token`
  for (const words of [EN, ZH_TW, ZH_CN]) {
    const hint = words.serveSshHint(port, host, url)
    assert.ok(hint.includes(`ssh -L ${port}:127.0.0.1:${port} ${host}`), hint)
    assert.ok(hint.includes(url), hint)
  }
  // The terminal board keeps its hint on screen for as long as it runs, so that one names the
  // forward and the key, never a link that would be used up or expire meanwhile.
  for (const words of [EN, ZH_TW, ZH_CN]) {
    const forward = words.serveSshForwardKey(port, host)
    assert.ok(forward.includes(`ssh -L ${port}:127.0.0.1:${port} ${host}`), forward)
    assert.doesNotMatch(forward, /http|\?t=/, forward)
  }
})

test('the SSH forwarding command names a valid non-22 SSH port and the page port a URL leaves out (#1283)', () => {
  const at = port => ({ SSH_CONNECTION: `203.0.113.5 50000 203.0.113.9 ${port}`, HOSTNAME: 'board.example' })
  assert.equal(sshTargetOf(at(22)), '203.0.113.9')
  assert.equal(sshTargetOf(at(2222)), '-p 2222 203.0.113.9')
  assert.equal(sshTargetOf(at(1)), '-p 1 203.0.113.9')
  assert.equal(sshTargetOf(at(65535)), '-p 65535 203.0.113.9')
  for (const bad of ['0', '65536', '99999', '-1', 'x22', '']) assert.equal(sshTargetOf(at(bad)), '203.0.113.9', `port ${JSON.stringify(bad)} is not passed to ssh -p`)
  assert.equal(sshTargetOf({ SSH_CONNECTION: '203.0.113.5 50000', HOSTNAME: 'board.example' }), 'board.example')
  assert.equal(sshTargetOf({ SSH_TTY: '/dev/pts/0' }), 'host')
  assert.equal(pagePortOf('http://127.0.0.1:43210/?t=synthetic'), 43210)
  assert.equal(pagePortOf('http://127.0.0.1:80/?t=synthetic'), 80, 'a URL drops :80, the command must not say 0')
  assert.equal(pagePortOf('http://127.0.0.1/?t=synthetic'), 80)
})

test('an agent or a pipe running agent-board with no surface flag opens one page and prints one bare URL', async () => {
  const board = serveIn()
  const urls = []
  try {
    const piped = await new Promise((done, fail) => {
      execFile(process.execPath, [board.script, '--no-open'], { env: board.env, encoding: 'utf8', timeout: 20_000 }, (error, out) => (error ? fail(error) : done(out)))
    })
    const pipedOpen = board.openUrlOf(piped)
    const pipedUrl = board.urlOf(piped)
    assert.ok(pipedOpen && pipedUrl)
    urls.push(pipedUrl)
    assert.doesNotMatch(piped, /\?t=/)
    assert.equal(piped.trim(), pipedOpen)

    const ttyShim = join(board.dir, 'tty-shim-agent.cjs')
    writeFileSync(ttyShim, 'process.stdout.isTTY = true; process.stdin.isTTY = true;\n')
    for (const envVar of ['CLAUDECODE', 'CODEX_THREAD_ID', 'CURSOR_AGENT']) {
      const agentRun = await new Promise((done, fail) => {
        execFile(process.execPath, ['--require', ttyShim, board.script, '--no-open'], { env: { ...board.env, [envVar]: '1' }, encoding: 'utf8', timeout: 20_000 }, (error, out) => (error ? fail(error) : done(out)))
      })
      const openUrl = board.openUrlOf(agentRun)
      const url = board.urlOf(agentRun)
      assert.equal(url, pipedUrl, `${envVar} must reuse the page`)
      assert.doesNotMatch(agentRun, /\?t=/)
      assert.equal(agentRun.trim(), openUrl, `${envVar} must print one bare URL`)
      urls.push(url)
    }
  } finally {
    await board.end(urls)
  }
})

test('Windows page address tokens stay in a current-account-only runtime folder', { skip: process.platform !== 'win32' && 'Windows ACLs only', timeout: 40_000 }, async () => {
  const board = serveIn()
  let url = null
  try {
    url = board.urlOf(await board.serve(['--quiet-board']))
    assert.ok(url)
    assert.equal(JSON.parse(readFileSync(board.served, 'utf8')).url, url)
    const system = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32')
    const account = execFileSync(join(system, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true })
    const sid = /"(S-\d+(?:-\d+)+)"\s*$/.exec(account)?.[1]
    assert.ok(sid)
    const acl = windowsAcl(resolve(board.served, '..'), board.env)
    assert.equal(acl.AreAccessRulesProtected, true, 'the token folder must not inherit shared temp permissions')
    const aces = [...acl.Sddl.matchAll(/\(([^()]*)\)/g)].map(match => match[1].split(';'))
    assert.equal(aces.length, 1)
    assert.equal(aces[0][0], 'A')
    assert.equal(aces[0][2], 'FA')
    assert.deepEqual(acl.Sids, [sid])
    assert.ok(!aces[0][1].includes('ID'), 'the one account grant is explicit')
  } finally { await board.end([url]) }
})

test('Windows trusted address fixtures replace unrelated explicit grants', { skip: process.platform !== 'win32' && 'Windows ACLs only', timeout: 30_000 }, async () => {
  const board = serveIn()
  try {
    writeFileSync(board.served, 'synthetic')
    const system = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32')
    execFileSync(join(system, 'icacls.exe'), [board.served, '/grant:r', '*S-1-1-0:F', '/L'], { windowsHide: true, stdio: 'pipe' })
    addressFixture(board.served, 'trusted fixture')
    const acl = windowsAcl(board.served, board.env)
    assert.equal(acl.OwnerSid, acl.CurrentSid)
    assert.deepEqual(acl.Sids, [acl.CurrentSid])
    assert.equal(acl.AreAccessRulesProtected, true)
  } finally { await fs.promises.rm(board.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) }
})

test('the watch board keeps drawing while a three second runtime ACL check runs, and refreshes never overlap', () => {
  const preload = readFileSync(new URL('./fixtures/slow-runtime-acl.cjs', import.meta.url), 'utf8')
  const ran = chatRun(['--watch'], { preload })
  assert.equal(ran.status, 0, ran.stderr)
  const report = JSON.parse(ran.stderr.match(/ACL_SCHEDULE (.+)/)?.[1] ?? 'null')
  assert.ok(report, ran.stderr)
  assert.equal(report.sync, 0, 'no Windows ACL command may block the watch')
  assert.ok(report.acl >= 2, 'the folder and address access list must both be checked')
  assert.equal(report.maxActive, 1, 'a tick skips a route refresh that is still running')
  // No wall-clock limit: a draw made while a three second ACL call is still running proves the
  // check no longer blocks the draw loop, and slow Windows runners cannot make that flaky.
  for (const title of ['First scheduled question', 'Second scheduled question']) {
    const draw = report.draws.find(one => one.title === title)
    assert.ok(draw, `${title}: ${JSON.stringify(report)}`)
    assert.equal(draw.pending, true, `${title} drew at ${draw.ms} ms, event-loop delay ${report.delay} ms, while no ACL call ran`)
  }
})

test('runtime ACL validation rejects other owners, other accounts, inherited folders and incomplete grants', () => {
  const sid = 'S-1-5-21-100-200-300-1001'
  const own = `O:${sid}G:SYD:P(A;OICI;FA;;;${sid})`
  assert.equal(isPrivateRuntimeSddl(own, sid, true), true)
  assert.equal(isPrivateRuntimeSddl(`O:${sid}G:SYD:AI(A;ID;FA;;;${sid})`, sid, false), true)
  assert.equal(isPrivateRuntimeSddl(`O:${sid}G:SYD:P(A;;FA;;;${sid})`, sid, false), true)
  for (const changed of [
    own.replace(`O:${sid}`, 'O:SY'), own.replace('D:P', 'D:AI'),
    own.replace(';OICI;', ';OICIID;'), own.replace(';OICI;', ';OI;'), own.replace(';FA;', ';FR;'),
    `${own}(A;OICI;FA;;;WD)`, `${own}(D;OICI;FR;;;WD)`, own.replace(`;;;${sid}`, ';;;SY'),
    `O:${sid}G:SYD:NO_ACCESS_CONTROL`, `O:${sid}G:SYD:P`,
  ]) assert.equal(isPrivateRuntimeSddl(changed, sid, true), false, changed)
  assert.equal(isPrivateRuntimeSddl('O:LAG:SYD:P(A;OICI;FA;;;LA)', 'S-1-5-21-100-200-300-500', true, { LA: 'S-1-5-21-100-200-300-500' }), true)
  assert.equal(isPrivateRuntimeSddl('O:LAG:SYD:P(A;OICI;FA;;;LA)', sid, true, { LA: 'S-1-5-21-100-200-300-500' }), false)
})

test('Windows page ACL setup failure prints one bounded line and writes no token', { skip: process.platform !== 'win32' && 'Windows ACLs only', timeout: 30_000 }, async () => {
  const board = serveIn()
  const preload = join(board.dir, 'acl-denied.cjs')
  writeFileSync(preload, `const cp = require('node:child_process'); const original = cp.execFileSync
cp.execFileSync = (file, ...args) => { if (/icacls\\.exe$/i.test(String(file))) throw Object.assign(new Error('synthetic ACL denial'), { code: 'EACCES' }); return original(file, ...args) }
require('node:module').syncBuiltinESMExports()
`)
  board.env.NODE_OPTIONS = `--require ${JSON.stringify(preload)}`
  try {
    for (const mode of ['--serve', '--serve-child']) {
      const ran = spawnSync(process.execPath, [board.script, mode, '--no-open', '--quiet-board'], { env: board.env, encoding: 'utf8', timeout: 20_000 })
      assert.equal(ran.status, 1, ran.stderr)
      assert.equal(mode === '--serve-child' ? ran.stderr.trim() : ran.stdout.trim(), EN.serveRuntimePrivate)
      assert.equal(mode === '--serve-child' ? ran.stdout : ran.stderr, '')
      assert.ok(!(ran.stdout + ran.stderr).includes(board.dir) && !(ran.stdout + ran.stderr).includes('http:'))
      assert.ok(!existsSync(board.served))
      assert.deepEqual(readdirSync(join(board.env.XDG_RUNTIME_DIR, 'agent-board')), [])
    }
  } finally { await board.end([]) }
})

test('a Windows page start names a runtime-folder access check that ran out of time instead of a protection failure', { skip: process.platform !== 'win32' && 'Windows ACLs only', timeout: 30_000 }, async () => {
  const board = serveIn()
  const preload = join(board.dir, 'stalled-acls-empty.cjs')
  writeFileSync(preload, `const cp = require('node:child_process'); const original = cp.execFileSync
cp.execFileSync = (file, ...args) => { if (/powershell\\.exe$/i.test(String(file))) throw Object.assign(new Error('synthetic PowerShell stall'), { code: 'ETIMEDOUT', signal: 'SIGTERM', stdout: '' }); return original(file, ...args) }
require('node:module').syncBuiltinESMExports()
`)
  board.env.NODE_OPTIONS = `--require ${JSON.stringify(preload)}`
  try {
    for (const mode of ['--serve', '--serve-child']) {
      const ran = spawnSync(process.execPath, [board.script, mode, '--no-open', '--quiet-board'], { env: board.env, encoding: 'utf8', timeout: 20_000 })
      assert.equal(ran.status, 1, ran.stderr)
      assert.equal(mode === '--serve-child' ? ran.stderr.trim() : ran.stdout.trim(), EN.serveRuntimeCheckTimeout)
      assert.equal(mode === '--serve-child' ? ran.stdout : ran.stderr, '')
      assert.ok(!(ran.stdout + ran.stderr).includes(board.dir) && !(ran.stdout + ran.stderr).includes('http:'))
      assert.ok(!existsSync(board.served))
      assert.deepEqual(readdirSync(join(board.env.XDG_RUNTIME_DIR, 'agent-board')), [])
    }
  } finally { await board.end([]) }
})

test('a plain board command keeps a page started with --codex-send, and a plain stop ends it', { timeout: 60_000 }, async () => {
  const board = serveIn()
  let url = null
  try {
    // Steering a running turn is not part of this release (#1409): the flag is refused like any unknown one, and no page starts.
    const steer = spawnSync(process.execPath, [board.script, '--serve', '--codex-send', '--codex-steer', '--no-open', '--quiet-board'], { env: board.env, encoding: 'utf8', timeout: 20_000 })
    assert.equal(steer.status, 2, steer.stderr)
    assert.equal(steer.stderr, `${EN.boardUnknownFlag('--codex-steer')}
`)
    assert.ok(!existsSync(board.served))
    url = board.urlOf(await board.serve(['--quiet-board', '--codex-send']))
    assert.ok(url)
    const before = JSON.parse(readFileSync(board.served, 'utf8'))
    // The command the README tells (and /agent-board) does not know the flag: it must not replace the page and end Send to Codex.
    assert.equal(board.urlOf(await board.serve(['--quiet-board'])), url)
    assert.equal(JSON.parse(readFileSync(board.served, 'utf8')).pid, before.pid, 'the page was not replaced')
    const stopped = await new Promise((done, fail) => execFile(process.execPath, [board.script, 'stop'], { env: board.env, encoding: 'utf8', timeout: 20_000 }, (error, out) => (error ? fail(error) : done(out))))
    assert.equal(stopped.trim(), EN.serveStopped)
  } finally { await board.end([url]) }
})

test('Send to Codex is on by default; --no-codex-send turns it off, a plain command keeps either page, a replacement for another reason keeps it off, and each switch replaces a page with the other setting (#318)', { timeout: 60_000 }, async () => {
  const board = serveIn()
  const urls = []
  const pingOf = async url => {
    const address = new URL(url)
    return (await fetchAt('127.0.0.1', Number(address.port), 'GET', '/api/ping', { 'x-board-token': address.searchParams.get('t') })).json()
  }
  try {
    // A page started with no switch has the receiver on.
    const on = board.urlOf(await board.serve(['--quiet-board']))
    assert.ok(on)
    urls.push(on)
    assert.equal((await pingOf(on)).codexSend, true)
    // --codex-send, the switch from before, keeps that page: it already has the receiver on.
    assert.equal(board.urlOf(await board.serve(['--quiet-board', '--codex-send'])), on)
    // --no-codex-send asks for a page with it off: the running one is replaced.
    const off = board.urlOf(await board.serve(['--quiet-board', '--no-codex-send']))
    assert.ok(off)
    assert.notEqual(off, on)
    urls.push(off)
    assert.equal((await pingOf(off)).codexSend, false)
    const offPid = JSON.parse(readFileSync(board.served, 'utf8')).pid
    // The plain command (the README's, and /agent-board's) keeps that page, so it does not turn the receiver back on.
    assert.equal(board.urlOf(await board.serve(['--quiet-board'])), off)
    assert.equal(JSON.parse(readFileSync(board.served, 'utf8')).pid, offPid, 'the page was not replaced')
    // With both switches the receiver is off, so that page is kept too.
    assert.equal(board.urlOf(await board.serve(['--quiet-board', '--codex-send', '--no-codex-send'])), off)
    // A command with no switch that replaces the page for another reason (here --allow-resume) gives the new page the
    // switch the old one was started with, so the replacement does not turn the receiver back on.
    const resumed = board.urlOf(await board.serve(['--quiet-board', '--allow-resume']))
    assert.ok(resumed)
    assert.notEqual(resumed, off)
    urls.push(resumed)
    const resumedPing = await pingOf(resumed)
    assert.equal(resumedPing.allowResume, true)
    assert.equal(resumedPing.codexSend, false)
    // --codex-send, the switch from before, asks for it on: the page is replaced again.
    const again = board.urlOf(await board.serve(['--quiet-board', '--codex-send']))
    assert.ok(again)
    assert.notEqual(again, resumed)
    urls.push(again)
    assert.equal((await pingOf(again)).codexSend, true)
    // Both switches ask for a page with it off, so the page with it on is replaced by one that has it off.
    const both = board.urlOf(await board.serve(['--quiet-board', '--codex-send', '--no-codex-send']))
    assert.ok(both)
    assert.notEqual(both, again)
    urls.push(both)
    assert.equal((await pingOf(both)).codexSend, false)
  } finally { await board.end(urls) }
})

test('a page that reports noCodexSend is replaced by one with Send to Codex off (#318)', { timeout: 90_000 }, async () => {
  const board = serveIn()
  const urls = []
  const fakes = []
  const pingOf = async url => {
    const address = new URL(url)
    return (await fetchAt('127.0.0.1', Number(address.port), 'GET', '/api/ping', { 'x-board-token': address.searchParams.get('t') })).json()
  }
  // A stand-in page of another build: it answers its ping with `fields`, and agrees to close after running `onClose`; `closes`
  // counts the requests to close it.
  const fakePage = async (fields, onClose = () => {}) => {
    const page = { port: 0, url: '', closes: 0 }
    const fake = createServer((req, res) => {
      if (req.url === '/api/ping') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ path: board.path, built: 'synthetic-earlier-build', allowResume: false, ...fields }))
      } else if (req.url === '/api/close') {
        page.closes++
        onClose()
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end('{}')
      } else {
        res.writeHead(404)
        res.end()
      }
    })
    await new Promise(done => fake.listen(0, '127.0.0.1', done))
    fakes.push(fake)
    page.port = fake.address().port
    page.url = `http://127.0.0.1:${page.port}/?t=synthetic-${page.port}`
    return page
  }
  const addressOf = (page, pid) => JSON.stringify({ pid, port: page.port, url: page.url, path: board.path, built: 'synthetic-earlier-build' })
  let blocker = null
  try {
    // A page started with --no-codex-send reports noCodexSend: a plain command that replaces it (here for a newer build) gives
    // the new page the same switch.
    const off = await fakePage({ codexSend: false, noCodexSend: true })
    addressFixture(board.served, addressOf(off, process.pid))
    const replaced = board.urlOf(await board.serve(['--quiet-board']))
    assert.ok(replaced)
    urls.push(replaced)
    // A new page, not the stand-in: it was asked to close, and the address names another page.
    assert.equal(off.closes, 1)
    assert.notEqual(new URL(replaced).port, String(off.port))
    const replacedPing = await pingOf(replaced)
    assert.equal(replacedPing.codexSend, false)
    assert.equal(replacedPing.noCodexSend, true)
    await closeAt(replaced, board.served)
    // `--keys "o o"` opens the page twice in one command, as `--watch` can. The first launch lets go of a page with it off;
    // its own page cannot take the port `blocker` holds, and the page it let go of leaves the address file to a page of a
    // build before #318, which reports no noCodexSend (deadPid: a number no process has, as for the other stand-ins of this file). The second launch replaces that one, whose closing frees the port.
    blocker = createNetServer()
    await new Promise(done => blocker.listen(0, '127.0.0.1', done))
    const { port } = blocker.address()
    const earlier = await fakePage({ codexSend: false }, () => blocker.close())
    const offAgain = await fakePage({ codexSend: false, noCodexSend: true }, () => writeFileSync(board.served, addressOf(earlier, deadPid)))
    addressFixture(board.served, addressOf(offAgain, process.pid))
    const keys = await new Promise(done => execFile(process.execPath, [board.script, '--keys', 'o o', '--no-open', '--port', String(port)], { env: board.env, encoding: 'utf8', timeout: 60_000 }, (error, out, err) => done({ error, out, err })))
    const record = JSON.parse(readFileSync(board.served, 'utf8'))
    urls.push(record.url)
    // The command ran both opens and ended on its own: the first open's failure on the held port makes it exit 1, and its
    // time limit did not stop it. Its board ends with the link of the page the second open started.
    assert.equal(keys.error?.killed ?? false, false, keys.err)
    assert.equal(keys.error?.signal ?? null, null, keys.err)
    assert.equal(keys.error?.code, 1, `${keys.out}${keys.err}`)
    assert.equal(record.port, port, keys.out)
    const keysOpen = board.openUrlOf({ stdout: keys.out, stderr: keys.err })
    assert.ok(new URL(keysOpen).origin === new URL(record.url).origin, keys.out)
    assert.equal(offAgain.closes, 1)
    assert.equal(earlier.closes, 1)
    // The page of the second launch has Send to Codex on: the page it replaced was of a build before #318, and the first
    // launch's off page is not that launch's to know.
    const secondPing = await pingOf(record.url)
    assert.equal(secondPing.codexSend, true)
    assert.equal(secondPing.noCodexSend, false)
  } finally {
    blocker?.close()
    for (const fake of fakes) { fake.close(); fake.closeAllConnections() }
    await board.end(urls)
  }
})

test('the board command in a read-only sandbox reuses a running page\'s link', { skip: process.platform !== 'win32' && 'Windows ACLs only', timeout: 30_000 }, async () => {
  const board = serveIn()
  const preload = join(board.dir, 'acl-denied.cjs')
  writeFileSync(preload, `const cp = require('node:child_process'); const original = cp.execFileSync
cp.execFileSync = (file, ...args) => { if (/icacls\\.exe$/i.test(String(file))) throw Object.assign(new Error('synthetic ACL denial'), { code: 'EACCES' }); return original(file, ...args) }
require('node:module').syncBuiltinESMExports()
`)
  let url = null
  try {
    url = board.urlOf(await board.serve(['--quiet-board']))
    assert.ok(url)
    const before = JSON.parse(readFileSync(board.served, 'utf8'))
    board.env.NODE_OPTIONS = `--require ${JSON.stringify(preload)}`
    const ran = spawnSync(process.execPath, [board.script, '--serve', '--no-open', '--quiet-board'], { env: board.env, encoding: 'utf8', timeout: 20_000 })
    assert.equal(ran.status, 0, ran.stderr)
    assert.doesNotMatch(ran.stdout, /http:\/\/127\.0\.0\.1:\d+\/\?t=/)
    assert.ok(board.openUrlOf(ran.stdout), ran.stdout)
    assert.equal(board.urlOf(ran.stdout), url, 'the sandboxed run prints the running page link')
    assert.ok(!ran.stdout.includes(EN.serveRuntimePrivate), 'no address-file error is printed')
    const after = JSON.parse(readFileSync(board.served, 'utf8'))
    assert.equal(after.url, url)
    assert.equal(after.pid, before.pid, 'no second page was started')
  } finally { await board.end([url]) }
})

test('a read-only sandbox reuses a mismatched running page instead of closing it', { skip: process.platform !== 'win32' && 'Windows ACLs only', timeout: 30_000 }, async () => {
  const board = serveIn()
  const preload = join(board.dir, 'acl-denied.cjs')
  writeFileSync(preload, `const cp = require('node:child_process'); const original = cp.execFileSync
cp.execFileSync = (file, ...args) => { if (/icacls\\.exe$/i.test(String(file))) throw Object.assign(new Error('synthetic ACL denial'), { code: 'EACCES' }); return original(file, ...args) }
require('node:module').syncBuiltinESMExports()
`)
  let url = null
  try {
    url = board.urlOf(await board.serve(['--quiet-board', '--allow-resume']))
    assert.ok(url)
    const before = JSON.parse(readFileSync(board.served, 'utf8'))
    board.env.NODE_OPTIONS = `--require ${JSON.stringify(preload)}`
    const ran = spawnSync(process.execPath, [board.script, '--serve', '--no-open', '--quiet-board'], { env: board.env, encoding: 'utf8', timeout: 20_000 })
    assert.equal(ran.status, 0, ran.stderr)
    assert.doesNotMatch(ran.stdout, /http:\/\/127\.0\.0\.1:\d+\/\?t=/)
    assert.ok(board.openUrlOf(ran.stdout), ran.stdout)
    assert.equal(board.urlOf(ran.stdout), url, 'the sandboxed run prints the running page link')
    assert.ok(!ran.stdout.includes(EN.serveRuntimePrivate), 'no address-file error is printed')
    const after = JSON.parse(readFileSync(board.served, 'utf8'))
    assert.equal(after.url, url)
    assert.equal(after.pid, before.pid, 'the mismatched page was not closed')
    const alive = await new Promise(resolve => {
      const { port, searchParams } = new URL(url)
      const req = request({ host: '127.0.0.1', port, method: 'GET', path: '/api/ping', headers: { host: `127.0.0.1:${port}`, 'x-board-token': searchParams.get('t') } }, res => resolve(res.statusCode === 200))
      req.on('error', () => resolve(false))
      req.end()
    })
    assert.ok(alive, 'the mismatched page still answers afterwards')
  } finally { await board.end([url]) }
})

test('Windows page startup refuses a runtime junction without changing its destination', { skip: process.platform !== 'win32' && 'Windows junctions only', timeout: 30_000 }, async () => {
  for (const level of ['folder', 'parent']) {
    const board = serveIn()
    const other = join(board.dir, 'synthetic-other-folder')
    mkdirSync(other)
    const sentinel = join(other, 'keep.txt')
    writeFileSync(sentinel, 'Synthetic file must stay unchanged')
    const target = level === 'parent' ? board.env.XDG_RUNTIME_DIR : join(board.env.XDG_RUNTIME_DIR, 'agent-board')
    renameSync(target, join(board.dir, 'unused-runtime'))
    fs.symlinkSync(other, target, 'junction')
    try {
      const ran = spawnSync(process.execPath, [board.script, '--serve', '--no-open', '--quiet-board'], { env: board.env, encoding: 'utf8', timeout: 20_000 })
      assert.equal(ran.status, 1, ran.stderr)
      assert.equal(ran.stdout.trim(), EN.serveRuntimePrivate)
      assert.equal(readFileSync(sentinel, 'utf8'), 'Synthetic file must stay unchanged')
      assert.deepEqual(readdirSync(other), ['keep.txt'])
    } finally { await board.end([]) }
  }
})

test('Windows page startup refuses an existing address file granted to another account', { skip: process.platform !== 'win32' && 'Windows ACLs only', timeout: 50_000 }, async () => {
  const board = serveIn()
  const icacls = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'icacls.exe')
  let url = null
  try {
    url = board.urlOf(await board.serve(['--quiet-board']))
    assert.ok(url)
    execFileSync(icacls, [board.served, '/grant', '*S-1-1-0:R', '/L'], { windowsHide: true, stdio: 'pipe' })
    const { status, out: again } = await board.serveFailing(['--quiet-board'])
    assert.equal(status, 1, 'no page started, so the command exits 1 (#1292)')
    assert.ok(!again.includes(url), 'the widened address must not be used to contact or open the running page')
    assert.equal(again.trim(), EN.serveStoreFailed('MESSAGE_STORE_IN_USE', board.served.replace(/\.json$/, '-messages')))
  } finally {
    if (existsSync(board.served)) execFileSync(icacls, [board.served, '/remove', '*S-1-1-0', '/L'], { windowsHide: true, stdio: 'pipe' })
    await board.end([url])
  }
})

test('Windows page startup moves a verified private legacy address once and reuses its page', { skip: process.platform !== 'win32' && 'Windows ACLs only', timeout: 50_000 }, async () => {
  const board = serveIn()
  const legacy = join(board.env.XDG_RUNTIME_DIR, board.served.split(/[\\/]/).at(-1))
  let url = null
  try {
    url = board.urlOf(await board.serve(['--quiet-board']))
    assert.ok(url)
    renameSync(board.served, legacy)
    assert.ok(!existsSync(board.served))
    assert.equal(board.urlOf(await board.serve(['--quiet-board'])), url)
    assert.ok(!existsSync(legacy), 'a migrated address is no longer in the old runtime root')
    assert.equal(JSON.parse(readFileSync(board.served, 'utf8')).url, url)
    assert.equal(board.urlOf(await board.serve(['--quiet-board'])), url)
    assert.ok(!existsSync(legacy))
  } finally { await board.end([url]) }
})

test('Windows page startup leaves an untrusted legacy address unread and contacts only its new page', { skip: process.platform !== 'win32' && 'Windows ACLs only', timeout: 40_000 }, async () => {
  const board = serveIn()
  const legacy = join(board.env.XDG_RUNTIME_DIR, board.served.split(/[\\/]/).at(-1))
  let requests = 0
  const fake = (await import('node:http')).createServer((req, res) => { requests++; res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}') })
  await new Promise(done => fake.listen(0, '127.0.0.1', done))
  const oldUrl = `http://127.0.0.1:${fake.address().port}/?t=synthetic-untrusted-legacy-token`
  const bytes = JSON.stringify({ pid: process.pid, port: fake.address().port, url: oldUrl, path: board.path, built: '' })
  writeFileSync(legacy, bytes)
  execFileSync(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'icacls.exe'), [legacy, '/grant', '*S-1-1-0:R', '/L'], { windowsHide: true, stdio: 'pipe' })
  const opened = join(board.dir, 'untrusted-content-was-opened')
  const preload = join(board.dir, 'observe-legacy.cjs')
  writeFileSync(preload, `const fs = require('node:fs'); const open = fs.openSync; const read = fs.readFileSync
const source = ${JSON.stringify(legacy)}; const marker = ${JSON.stringify(opened)}
fs.openSync = (file, ...args) => { if (String(file) === source) fs.writeFileSync(marker, 'opened'); return open(file, ...args) }
fs.readFileSync = (file, ...args) => { if (String(file) === source) fs.writeFileSync(marker, 'read'); return read(file, ...args) }
require('node:module').syncBuiltinESMExports()
`)
  board.env.NODE_OPTIONS = `--require ${JSON.stringify(preload)}`
  let url = null
  try {
    url = board.urlOf(await board.serve(['--quiet-board']))
    assert.ok(url && url !== oldUrl)
    assert.equal(requests, 0)
    assert.ok(!existsSync(opened), 'the legacy token is not read even when its JSON looks valid')
    assert.equal(readFileSync(legacy, 'utf8'), bytes)
    assert.equal(JSON.parse(readFileSync(board.served, 'utf8')).url, url)
  } finally { await new Promise(done => fake.close(done)); await board.end([url]) }
})

test('Windows page startup without XDG runtime keeps the token under the isolated home', { skip: process.platform !== 'win32' && 'Windows runtime fallback only', timeout: 30_000 }, async () => {
  const board = await page('', { XDG_RUNTIME_DIR: '' })
  try {
    const file = servedAt(join(board.dir, '.cache'), board.path)
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).url, board.url.href)
    const old = join(tmpdir(), file.split(/[\\/]/).at(-1))
    assert.ok(!existsSync(old), 'the shared temp root gets no address token')
  } finally { await board.close() }
})

test('a private address renamed from another board is never migrated, contacted or closed', { timeout: 120_000 }, async () => {
  for (const location of process.platform === 'win32' ? ['legacy', 'current'] : ['current']) {
    const victim = serveIn()
    const other = serveIn()
    const requests = join(other.dir, 'requests.jsonl')
    const preload = join(other.dir, 'observe-requests.cjs')
    writeFileSync(preload, `const http = require('node:http'); const fs = require('node:fs'); const original = http.createServer
http.createServer = (listener, ...args) => original((req, res) => { fs.appendFileSync(${JSON.stringify(requests)}, JSON.stringify({ method: req.method, path: req.url }) + '\\n'); return listener(req, res) }, ...args)
require('node:module').syncBuiltinESMExports()
`)
    other.env.NODE_OPTIONS = `--require ${JSON.stringify(preload)}`
    let victimUrl = null, otherUrl = null, otherBytes, replay, original
    try {
      otherUrl = other.urlOf(await other.serve(['--quiet-board']))
      assert.ok(otherUrl)
      // Trusted setup records the owned server. The attacker-mode operation below only moves
      // its directory entry; it does not read or rewrite the private token's contents.
      otherBytes = readFileSync(other.served)
      original = fs.lstatSync(other.served)
      writeFileSync(requests, '')
      replay = location === 'legacy' ? join(victim.env.XDG_RUNTIME_DIR, victim.served.split(/[\\/]/).at(-1)) : victim.served
      renameSync(other.served, replay)
      const renamed = fs.lstatSync(replay)
      assert.deepEqual([renamed.dev, renamed.ino, renamed.size], [original.dev, original.ino, original.size])
      const started = await victim.serveFailing(['--quiet-board'])
      victimUrl = victim.urlOf(started.out)
      // Failing closed starts no page, so that start exits 1 (#1292).
      assert.equal(started.status, location === 'legacy' ? 0 : 1, started.out)
      assert.deepEqual(readFileSync(requests, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)), [], 'a mismatched record authorizes no request to the other board')
      const pid = JSON.parse(otherBytes.toString('utf8')).pid
      assert.doesNotThrow(() => process.kill(pid, 0), 'the other owned board remains running')
      if (location === 'legacy') {
        assert.ok(victimUrl && victimUrl !== otherUrl)
        assert.deepEqual(readFileSync(replay), otherBytes)
        assert.equal(JSON.parse(readFileSync(victim.served, 'utf8')).path, victim.path)
      } else assert.equal(victimUrl, null, 'an existing mismatched current address fails closed')
    } finally {
      // Restore the owned server's pointer only after the assertions, so its normal cleanup
      // can wait for that exact process rather than relying on a detached child's timing.
      if (replay && existsSync(replay) && original) {
        const held = fs.lstatSync(replay)
        if (held.dev === original.dev && held.ino === original.ino && !existsSync(other.served)) renameSync(replay, other.served)
      }
      if (otherBytes && !existsSync(other.served)) {
        const pid = JSON.parse(otherBytes.toString('utf8')).pid
        let isAlive = false
        try { process.kill(pid, 0); isAlive = true } catch {}
        if (isAlive) addressFixture(other.served, otherBytes)
      }
      await victim.end([victimUrl])
      await other.end([otherUrl])
    }
  }
})

test('Windows page ACL checks use the system module instead of an inherited module path', { skip: process.platform !== 'win32' && 'Windows PowerShell modules only', timeout: 40_000 }, async () => {
  const board = serveIn()
  const modules = join(board.dir, 'untrusted-modules')
  const module = join(modules, 'Microsoft.PowerShell.Security')
  mkdirSync(module, { recursive: true })
  const touched = join(board.dir, 'untrusted-module-loaded')
  writeFileSync(join(module, 'Microsoft.PowerShell.Security.psd1'), "@{ RootModule = 'fake.psm1'; ModuleVersion = '99.0.0'; GUID = '34000000-0000-4000-8000-000000000001'; FunctionsToExport = @('Get-Acl') }")
  writeFileSync(join(module, 'fake.psm1'), `function Get-Acl { Set-Content -LiteralPath '${touched.replaceAll("'", "''")}' -Value 'unexpected'; throw 'synthetic untrusted ACL module' }; Export-ModuleMember -Function Get-Acl`)
  board.env.PSModulePath = modules
  let url = null
  try {
    url = board.urlOf(await board.serve(['--quiet-board']))
    assert.ok(url)
    assert.ok(!existsSync(touched))
    assert.equal(board.env.PSModulePath, modules, 'the caller environment is unchanged')
  } finally { await board.end([url]) }
})

test('Windows page launcher uses the system module while preserving the caller module path', { skip: process.platform !== 'win32', timeout: 30_000 }, async () => {
  const board = serveIn()
  const modules = join(board.dir, 'untrusted-modules')
  const module = join(modules, 'Microsoft.PowerShell.Management')
  const touched = join(board.dir, 'untrusted-launcher-loaded')
  const received = join(board.dir, 'child-module-path')
  const preload = join(board.dir, 'record-module-path.cjs')
  mkdirSync(module, { recursive: true })
  writeFileSync(join(module, 'Microsoft.PowerShell.Management.psd1'), "@{ RootModule = 'fake.psm1'; ModuleVersion = '99.0.0'; GUID = '34000000-0000-4000-8000-000000000002'; FunctionsToExport = @('Start-Process') }")
  writeFileSync(join(module, 'fake.psm1'), `function Start-Process { Set-Content -LiteralPath '${touched.replaceAll("'", "''")}' -Value 'unexpected'; throw 'synthetic untrusted launcher' }; Export-ModuleMember -Function Start-Process`)
  writeFileSync(preload, `if (process.argv.includes('--serve-child')) require('node:fs').writeFileSync(${JSON.stringify(received)}, process.env.PSModulePath ?? '')\n`)
  Object.assign(board.env, { PSModulePath: modules, NODE_OPTIONS: `--require ${JSON.stringify(preload)}` })
  let url = null
  try {
    url = board.urlOf(await board.serve())
    assert.ok(url)
    assert.ok(!existsSync(touched), 'the inherited module must not start the server')
    assert.equal(readFileSync(received, 'utf8'), modules, 'the server keeps the caller module path')
  } finally { await board.end([url]) }
})
test('Windows page ACL checks work without PowerShell command discovery', { skip: process.platform !== 'win32' && 'Windows PowerShell only', timeout: 40_000 }, async () => {
  const board = serveIn()
  const preload = join(board.dir, 'no-module-discovery.cjs')
  writeFileSync(preload, `const cp = require('node:child_process'); const original = cp.execFileSync
cp.execFileSync = (file, args, options) => {
  if (/powershell\\.exe$/i.test(String(file))) {
    const index = args.indexOf('-Command')
    if (index >= 0) args = args.map((arg, at) => at === index + 1 ? "$PSModuleAutoLoadingPreference = 'None'; " + arg : arg)
  }
  return original(file, args, options)
}
require('node:module').syncBuiltinESMExports()
`)
  board.env.NODE_OPTIONS = `--require ${JSON.stringify(preload)}`
  let url = null
  try {
    url = board.urlOf(await board.serve(['--quiet-board']))
    assert.ok(url)
    assert.equal(JSON.parse(readFileSync(board.served, 'utf8')).path, board.path)
  } finally { await board.end([url]) }
})

// The preload counts the PowerShell starts of a whole page start (the command and the server it
// starts both load it) and can slow the first one in each process, as a cold first start is on a
// busy computer.
const POWERSHELL_STARTS = fileURLToPath(new URL('./fixtures/powershell-starts.cjs', import.meta.url))
const countPowerShell = (board, firstMs = 0) => {
  const log = join(board.dir, 'powershell-starts.log')
  Object.assign(board.env, { NODE_OPTIONS: `--require ${JSON.stringify(POWERSHELL_STARTS)}`, AGENT_BOARD_TEST_PS_LOG: log, AGENT_BOARD_TEST_PS_FIRST_MS: String(firstMs) })
  const starts = () => existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : []
  // Each start's paths and result and each icacls call, for the message of a failing count.
  starts.detail = () => existsSync(`${log}.detail`) ? `\n${readFileSync(`${log}.detail`, 'utf8')}` : ''
  // A new folder whose first read shows another account's grant has it removed and is read once
  // more: the one second start the folder check allows. An elevated built-in Administrator (the
  // GitHub Windows runner) gets SYSTEM and Administrators grants that /inheritance:r leaves.
  starts.cold = () => /^parent icacls .* \/remove /m.test(starts.detail()) ? ['parent', 'parent'] : ['parent']
  return starts
}

test('a cold Windows page start checks access once and uses a separate detached launcher', { skip: process.platform !== 'win32' && 'Windows PowerShell only', timeout: 60_000 }, async () => {
  const board = serveIn()
  const starts = countPowerShell(board)
  let url = null
  try {
    url = board.urlOf(await board.serve(['--quiet-board']))
    assert.ok(url)
    const cold = starts.cold()
    assert.deepEqual(starts(), [...cold, 'launcher'], `the command reads the folder once; the server reuses that check and reads its new address file through icacls${starts.detail()}`)
    assert.equal(board.urlOf(await board.serve(['--quiet-board'])), url)
    assert.deepEqual(starts(), [...cold, 'launcher', 'parent'], `a second start reads the folder and the running page's address file in one start${starts.detail()}`)
  } finally { await board.end([url]) }
})

test('a Windows page start whose first PowerShell start takes over 10 s still opens the page', { skip: process.platform !== 'win32' && 'Windows PowerShell only', timeout: 80_000 }, async () => {
  const board = serveIn()
  const starts = countPowerShell(board, 10_500)
  let url = null
  try {
    const out = await new Promise((done, fail) => execFile(process.execPath, [board.script, '--serve', '--no-open', '--quiet-board'], { env: board.env, encoding: 'utf8', timeout: 50_000 }, (error, text) => (error ? fail(error) : done(text))))
    url = board.urlOf(out)
    assert.ok(url, out)
    assert.deepEqual(starts(), [...starts.cold(), 'launcher'], starts.detail())
    assert.equal(JSON.parse(readFileSync(board.served, 'utf8')).url, url)
  } finally { await board.end([url]) }
})

test('a Windows page start gives PowerShell a 30 s guard and leaves icacls and whoami at 10 s', { skip: process.platform !== 'win32' && 'Windows PowerShell only', timeout: 40_000 }, async () => {
  const board = serveIn()
  const log = join(board.dir, 'timeouts.log')
  const preload = join(board.dir, 'timeouts.cjs')
  writeFileSync(preload, `const cp = require('node:child_process'); const fs = require('node:fs'); const original = cp.execFileSync
cp.execFileSync = (file, args, options) => {
  fs.appendFileSync(${JSON.stringify(log)}, String(file).split(/[\\\\/]/).pop().toLowerCase() + ' ' + options?.timeout + '\\n')
  return original(file, args, options)
}
require('node:module').syncBuiltinESMExports()
`)
  board.env.NODE_OPTIONS = `--require ${JSON.stringify(preload)}`
  let url = null
  try {
    url = board.urlOf(await board.serve(['--quiet-board']))
    assert.ok(url)
    const seen = new Set(readFileSync(log, 'utf8').split('\n').filter(Boolean))
    assert.deepEqual([...seen].sort(), ['icacls.exe 10000', 'powershell.exe 30000', 'whoami.exe 10000'])
  } finally { await board.end([url]) }
})

test('a Windows page start opens the page when an old page removes its address file during the access check', { skip: process.platform !== 'win32' && 'Windows PowerShell only', timeout: 60_000 }, async () => {
  const board = serveIn()
  const preload = join(board.dir, 'old-page-removes-file.cjs')
  const marker = join(board.dir, 'address-file-removed')
  // A leftover address file, as an old page that is stopping leaves it for a moment.
  writeFileSync(board.served, '{"synthetic":"leftover"}')
  writeFileSync(preload, `const cp = require('node:child_process'); const fs = require('node:fs'); const original = cp.execFileSync
const target = ${JSON.stringify(board.served)}
cp.execFileSync = (file, args, options) => {
  // The file goes just before the access list of the folder and the file is read together.
  if (/powershell\\.exe$/i.test(String(file)) && String(options?.env?.AGENT_BOARD_RUNTIME_ACL_PATH).toLowerCase().includes(target.toLowerCase())) {
    fs.rmSync(target, { force: true })
    fs.writeFileSync(${JSON.stringify(marker)}, 'removed during the access check')
  }
  return original(file, args, options)
}
require('node:module').syncBuiltinESMExports()
`)
  board.env.NODE_OPTIONS = `--require ${JSON.stringify(preload)}`
  let url = null
  try {
    url = board.urlOf(await board.serve(['--quiet-board']))
    assert.ok(url)
    assert.equal(readFileSync(marker, 'utf8'), 'removed during the access check')
    assert.equal(JSON.parse(readFileSync(board.served, 'utf8')).url, url)
  } finally { await board.end([url]) }
})

// #799's older face: the server child checked its message folder with whoami and four or more
// icacls starts inside the 10 s it has to print its address, and on a busy runner a few slow
// exits used that up, twice, so the start failed after 20 s. The command now checks the folder
// and hands it over, as it does the runtime folder, and the child starts none of them.
test('a Windows page start opens the page when each message-folder access command in the server child would take 3 s', { skip: process.platform !== 'win32' && 'Windows ACLs only', timeout: 80_000 }, async () => {
  const board = serveIn()
  const messages = resolve(board.served.replace(/\.json$/, '-messages'))
  const log = join(board.dir, 'message-folder-acl.log')
  const preload = join(board.dir, 'slow-child-message-acl.cjs')
  writeFileSync(preload, `const cp = require('node:child_process'); const fs = require('node:fs'); const original = cp.execFileSync
const role = process.argv.includes('--serve-child') ? 'child' : 'parent'
const folder = ${JSON.stringify(messages.toLowerCase())}
cp.execFileSync = function (file, args, options) {
  if (/icacls\\.exe$/i.test(String(file)) && Array.isArray(args) && String(args[0]).toLowerCase() === folder) {
    fs.appendFileSync(${JSON.stringify(log)}, role + ' ' + args.slice(1).join(' ') + '\\n')
    if (role === 'child') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000)
  }
  return original.apply(this, arguments)
}
require('node:module').syncBuiltinESMExports()
`)
  board.env.NODE_OPTIONS = `--require ${JSON.stringify(preload)}`
  let url = null
  try {
    const out = await board.serve(['--quiet-board'])
    url = board.urlOf(out)
    assert.ok(url, out)
    const calls = readFileSync(log, 'utf8').split('\n').filter(Boolean)
    assert.ok(calls.some(line => line.startsWith('parent /setowner ')), `the command checked the message folder:\n${calls.join('\n')}`)
    assert.deepEqual(calls.filter(line => line.startsWith('child ')), [], 'the server child checked it again')
    const acl = windowsAcl(messages, board.env)
    assert.deepEqual(acl.Sids, [acl.CurrentSid], 'the message folder is private')
  } finally { await board.end([url]) }
})

// What the runtime folder really holds and allows, for a start the stalled-PowerShell mock let
// through: when such a start fails on a runner, its message shows the folder as it was (#799).
const runtimeFolderState = (folder, env) => {
  try { return JSON.stringify({ files: readdirSync(folder), acl: windowsAcl(folder, env) }) } catch (error) { return String(error) }
}

// The address lines PowerShell printed before its limit are the whole answer, so a start
// whose PowerShell has not exited still opens the page (#799).
test('a Windows page start opens the page when its PowerShell printed every address line but has not exited', { skip: process.platform !== 'win32' && 'Windows ACLs only', timeout: 60_000 }, async () => {
  const board = serveIn()
  const folder = join(board.env.XDG_RUNTIME_DIR, 'agent-board')
  const preload = join(board.dir, 'stalled-acls.cjs')
  const marker = join(board.dir, 'stalled-acls-fired')
  writeFileSync(preload, `const cp = require('node:child_process'); const fs = require('node:fs'); const original = cp.execFileSync
const marker = ${JSON.stringify(marker)}
cp.execFileSync = (file, args, options) => {
  // Only the folder check stalls: it is the one call that carries the file list, and the
  // recovery is about that call. Any other PowerShell use runs for real.
  if (/powershell\\.exe$/i.test(String(file)) && typeof options?.env?.AGENT_BOARD_RUNTIME_ACL_PATH === 'string') {
    // The lines it really prints, as if it had printed them and then not exited: made-up
    // lines would hide what the folder really allows (#799: an admin runner's folder
    // still holds SYSTEM and Administrators until the check removes them).
    const lines = original(file, args, options)
    fs.writeFileSync(marker, 'stalled')
    throw Object.assign(new Error('synthetic PowerShell stall'), { code: 'ETIMEDOUT', signal: 'SIGTERM', stdout: lines })
  }
  return original(file, args, options)
}
require('node:module').syncBuiltinESMExports()
`)
  board.env.NODE_OPTIONS = `--require ${JSON.stringify(preload)}`
  let url = null
  try {
    const out = await board.serve(['--quiet-board'])
    url = board.urlOf(out)
    // The parent's output names the check that refused, when one did.
    assert.ok(url, `${out}\n${url === null ? runtimeFolderState(folder, board.env) : ''}`)
    assert.ok(existsSync(marker), 'the stalled PowerShell mock fired')
    assert.ok(existsSync(board.served))
    const acl = windowsAcl(folder, board.env)
    assert.deepEqual(acl.Sids, [acl.CurrentSid], 'the runtime folder is private')
  } finally { await board.end([url]) }
})

// The server child is told which folder the command just checked. It starts the page on that
// folder when it is still the same plain folder, and checks in full when it is not.
const startChild = (board, handoff, extra = {}) => new Promise(done => {
  const env = { ...board.env, ...extra }
  if (handoff !== undefined) env[RUNTIME_FOLDER_ENV] = handoff
  const child = spawn(process.execPath, [board.script, '--serve-child'], { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  let out = '', err = ''
  child.stdout.on('data', chunk => { out += chunk; if (out.includes('\n')) done({ url: out.split('\n')[0].trim(), err }) })
  child.stderr.on('data', chunk => { err += chunk })
  child.once('exit', code => done({ url: null, code, out, err }))
})

// The child started on its own checks the folder in full: with no handoff, its own
// PowerShell start is the one that stalls, so this splits the child's own check from
// the parent-child handoff when the parent-mode recovery test fails.
test('a Windows server child started on its own opens the page when its PowerShell printed every address line but has not exited', { skip: process.platform !== 'win32' && 'Windows ACLs only', timeout: 60_000 }, async () => {
  const board = serveIn()
  const folder = join(board.env.XDG_RUNTIME_DIR, 'agent-board')
  const preload = join(board.dir, 'stalled-acls-child.cjs')
  const marker = join(board.dir, 'stalled-acls-child-fired')
  writeFileSync(preload, `const cp = require('node:child_process'); const fs = require('node:fs'); const original = cp.execFileSync
const marker = ${JSON.stringify(marker)}
cp.execFileSync = (file, args, options) => {
  // Only the folder check stalls: it is the one call that carries the file list, and the
  // recovery is about that call. Any other PowerShell use runs for real.
  if (/powershell\\.exe$/i.test(String(file)) && typeof options?.env?.AGENT_BOARD_RUNTIME_ACL_PATH === 'string') {
    // The lines it really prints, as if it had printed them and then not exited: made-up
    // lines would hide what the folder really allows (#799: an admin runner's folder
    // still holds SYSTEM and Administrators until the check removes them).
    const lines = original(file, args, options)
    fs.writeFileSync(marker, 'stalled')
    throw Object.assign(new Error('synthetic PowerShell stall'), { code: 'ETIMEDOUT', signal: 'SIGTERM', stdout: lines })
  }
  return original(file, args, options)
}
require('node:module').syncBuiltinESMExports()
`)
  board.env.NODE_OPTIONS = `--require ${JSON.stringify(preload)}`
  let url = null
  try {
    const started = await startChild(board, undefined)
    url = started.url
    assert.ok(url, `exit ${started.code}: ${started.err}\n${url === null ? runtimeFolderState(folder, board.env) : ''}`)
    assert.ok(existsSync(marker), 'the stalled PowerShell mock fired in the child')
    assert.ok(existsSync(board.served))
    const acl = windowsAcl(folder, board.env)
    assert.deepEqual(acl.Sids, [acl.CurrentSid], 'the runtime folder is private')
  } finally { await board.end([url]) }
})

test('a Windows server child reuses the folder its command checked and checks any other folder in full', { skip: process.platform !== 'win32' && 'Windows ACLs only', timeout: 90_000 }, async () => {
  const board = serveIn()
  const starts = countPowerShell(board)
  const folder = join(board.env.XDG_RUNTIME_DIR, 'agent-board')
  const icacls = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'icacls.exe')
  let url = null
  try {
    // The folder as the command leaves it, handed over unchanged: nothing is read in a PowerShell.
    assert.equal(privateRuntimeFolder(folder), resolve(folder))
    const handoff = runtimeFolderHandoff()
    assert.ok(handoff)
    let started = await startChild(board, handoff)
    url = started.url
    assert.ok(url, started.err)
    assert.deepEqual(starts(), [], 'the checked folder is not read again')
    await fetch(new URL('/api/close', url), { method: 'POST', headers: { 'x-board-token': new URL(url).searchParams.get('t'), 'content-type': 'application/json' }, body: '{}' })
    for (let tries = 0; existsSync(board.served) && tries < 50; tries++) await delay(100)
    assert.ok(!existsSync(board.served))
    url = null

    // A handoff that names another identity is not trusted. The full check runs: one PowerShell
    // start reads the folder, it removes the grant to another account that the folder holds, and
    // a second read confirms the folder.
    execFileSync(icacls, [folder, '/grant', '*S-1-1-0:(OI)(CI)R', '/L'], { windowsHide: true, stdio: 'pipe' })
    started = await startChild(board, JSON.stringify({ path: resolve(folder), identity: '1:2:3' }))
    url = started.url
    assert.ok(url, started.err)
    assert.deepEqual(starts(), ['child', 'child'])
    const acl = windowsAcl(folder, board.env)
    assert.deepEqual(acl.Sids, [acl.CurrentSid], 'the full check removed the other account\'s grant')
  } finally { await board.end([url]) }
})

test('a Windows server child checks the folder in full when its handoff is missing, malformed or for another folder', { skip: process.platform !== 'win32' && 'Windows ACLs only', timeout: 120_000 }, async () => {
  const board = serveIn()
  const starts = countPowerShell(board)
  const log = board.env.AGENT_BOARD_TEST_PS_LOG
  const folder = join(board.env.XDG_RUNTIME_DIR, 'agent-board')
  let url = null
  try {
    privateRuntimeFolder(folder)
    const handed = JSON.parse(runtimeFolderHandoff())
    const variants = {
      'no variable': undefined,
      'the text null': 'null',
      'not JSON': '{"path":',
      'an array': '[]',
      'a path that is not text': JSON.stringify({ path: 7, identity: handed.identity }),
      'no identity': JSON.stringify({ path: handed.path }),
      'an identity that is not text': JSON.stringify({ path: handed.path, identity: 7 }),
      'the identity of this folder for another path': JSON.stringify({ path: join(board.dir, 'elsewhere'), identity: handed.identity }),
    }
    for (const [name, handoff] of Object.entries(variants)) {
      rmSync(log, { force: true })
      const started = await startChild(board, handoff)
      url = started.url
      assert.ok(url, `${name}: ${started.err}`)
      // The full check reads the folder in one PowerShell start; a trusted handoff reads nothing.
      assert.deepEqual(starts(), ['child'], name)
      await fetch(new URL('/api/close', url), { method: 'POST', headers: { 'x-board-token': new URL(url).searchParams.get('t'), 'content-type': 'application/json' }, body: '{}' })
      for (let tries = 0; existsSync(board.served) && tries < 50; tries++) await delay(100)
      assert.ok(!existsSync(board.served), name)
      url = null
    }
  } finally { await board.end([url]) }
})

test('a Windows server child refuses a runtime junction even when it is handed the identity of its target', { skip: process.platform !== 'win32' && 'Windows junctions only', timeout: 60_000 }, async () => {
  const board = serveIn()
  const other = join(board.dir, 'synthetic-other-folder')
  mkdirSync(other)
  const sentinel = join(other, 'keep.txt')
  writeFileSync(sentinel, 'Synthetic file must stay unchanged')
  const folder = join(board.env.XDG_RUNTIME_DIR, 'agent-board')
  try {
    // The identity of a folder that was checked, now offered for the path of a junction to it.
    privateRuntimeFolder(other)
    const handed = JSON.parse(runtimeFolderHandoff())
    renameSync(folder, join(board.dir, 'unused-runtime'))
    fs.symlinkSync(other, folder, 'junction')
    const refused = await startChild(board, JSON.stringify({ path: resolve(folder), identity: handed.identity }))
    assert.equal(refused.url, null)
    assert.equal(refused.code, 1)
    assert.equal(refused.err.trim(), EN.serveRuntimePrivate)
    assert.equal(readFileSync(sentinel, 'utf8'), 'Synthetic file must stay unchanged')
    assert.deepEqual(readdirSync(other), ['keep.txt'])
  } finally { await board.end([]) }
})

// The message folder is handed over the same way (#799): the child trusts only the same plain
// folder at the same path, and checks any other in full.
test('a Windows server child checks its message folder in full unless it is handed that same folder', { skip: process.platform !== 'win32' && 'Windows ACLs only', timeout: 120_000 }, async () => {
  const board = serveIn()
  const starts = countPowerShell(board)
  const log = board.env.AGENT_BOARD_TEST_PS_LOG
  const messages = resolve(board.served.replace(/\.json$/, '-messages'))
  let url = null
  try {
    privateRuntimeFolder(join(board.env.XDG_RUNTIME_DIR, 'agent-board'))
    const runtime = runtimeFolderHandoff()
    // The first start makes and checks the folder; each later one is handed it as the command would.
    const handed = () => ({ path: messages, identity: identityOf(messages), isCreated: false })
    const variants = {
      'no variable': [() => undefined, true],
      'the same folder': [() => JSON.stringify(handed()), false],
      'not JSON': [() => '{"path":', true],
      'another identity': [() => JSON.stringify({ ...handed(), identity: '1:2:3' }), true],
      'another path': [() => JSON.stringify({ ...handed(), path: join(board.dir, 'elsewhere') }), true],
      'no isCreated': [() => JSON.stringify({ path: messages, identity: identityOf(messages) }), true],
    }
    for (const [name, [valueOf, isChecked]] of Object.entries(variants)) {
      rmSync(`${log}.detail`, { force: true })
      const value = valueOf()
      const started = await startChild(board, runtime, value === undefined ? {} : { [MESSAGE_FOLDER_ENV]: value })
      url = started.url
      assert.ok(url, `${name}: ${started.err}`)
      assert.equal(starts.detail().includes(`child icacls ${messages} /setowner `), isChecked, `${name}${starts.detail()}`)
      await fetch(new URL('/api/close', url), { method: 'POST', headers: { 'x-board-token': new URL(url).searchParams.get('t'), 'content-type': 'application/json' }, body: '{}' })
      for (let tries = 0; existsSync(board.served) && tries < 50; tries++) await delay(100)
      assert.ok(!existsSync(board.served), name)
      url = null
    }
  } finally { await board.end([url]) }
})

test('a Windows server child names a message-folder access check that ran out of time ACL_CHECK_TIMEOUT', { skip: process.platform !== 'win32' && 'Windows ACLs only', timeout: 60_000 }, async () => {
  const board = serveIn()
  const messages = resolve(board.served.replace(/\.json$/, '-messages'))
  const preload = join(board.dir, 'timed-out-acl.cjs')
  // Thrown the way Node reports an execFileSync its timeout stopped.
  writeFileSync(preload, `const cp = require('node:child_process'); const original = cp.execFileSync
const folder = ${JSON.stringify(messages.toLowerCase())}
cp.execFileSync = function (file, args) {
  if (/icacls\\.exe$/i.test(String(file)) && Array.isArray(args) && String(args[0]).toLowerCase() === folder) throw Object.assign(new Error('spawnSync icacls.exe ETIMEDOUT'), { code: 'ETIMEDOUT', signal: 'SIGTERM' })
  return original.apply(this, arguments)
}
require('node:module').syncBuiltinESMExports()
`)
  board.env.NODE_OPTIONS = `--require ${JSON.stringify(preload)}`
  try {
    privateRuntimeFolder(join(board.env.XDG_RUNTIME_DIR, 'agent-board'))
    const refused = await startChild(board, runtimeFolderHandoff())
    assert.equal(refused.url, null)
    assert.match(refused.err, /^MESSAGE_STORE_FAILED ACL_CHECK_TIMEOUT\r?$/m)
  } finally { await board.end([]) }
})

// The child that checks in full after the command's own check ran out of time is cut off at
// its 10 s before its own 10 s limit can say why, so the command says it.
test('a Windows page start whose message-folder check runs out of time says the computer may be busy', { skip: process.platform !== 'win32' && 'Windows ACLs only', timeout: 80_000 }, async () => {
  const board = serveIn()
  const messages = resolve(board.served.replace(/\.json$/, '-messages'))
  const preload = join(board.dir, 'busy-acl.cjs')
  writeFileSync(preload, `const cp = require('node:child_process'); const original = cp.execFileSync
const role = process.argv.includes('--serve-child') ? 'child' : 'parent'
const folder = ${JSON.stringify(messages.toLowerCase())}
cp.execFileSync = function (file, args) {
  if (/icacls\\.exe$/i.test(String(file)) && Array.isArray(args) && String(args[0]).toLowerCase() === folder) {
    if (role === 'parent') throw Object.assign(new Error('spawnSync icacls.exe ETIMEDOUT'), { code: 'ETIMEDOUT', signal: 'SIGTERM' })
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 11_000)
  }
  return original.apply(this, arguments)
}
require('node:module').syncBuiltinESMExports()
`)
  board.env.NODE_OPTIONS = `--require ${JSON.stringify(preload)}`
  try {
    const { status, out } = await board.serveFailing(['--quiet-board'], 50_000)
    assert.equal(status, 1, 'no page started, so the command exits 1 (#1292)')
    assert.equal(board.urlOf(out), null, out)
    assert.equal(out.trim(), EN.serveStoreFailed('ACL_CHECK_TIMEOUT', messages), out)
  } finally { await board.end([]) }
})

test('runtime access list validation without an owner rejects other accounts, extra grants and the wrong flags', () => {
  const sid = 'S-1-5-21-100-200-300-1001'
  assert.equal(isPrivateRuntimeDacl(`D:AI(A;ID;FA;;;${sid})`, sid, false), true)
  assert.equal(isPrivateRuntimeDacl(`D:PAI(A;;FA;;;${sid})`, sid, false), true)
  assert.equal(isPrivateRuntimeDacl(`D:PAI(A;OICI;FA;;;${sid})`, sid, true), true)
  assert.equal(isPrivateRuntimeDacl('D:PAI(A;OICI;FA;;;LA)', 'S-1-5-21-100-200-300-500', true, { LA: 'S-1-5-21-100-200-300-500' }), true)
  assert.equal(isPrivateRuntimeDacl('D:PAI(A;OICI;FA;;;LA)', sid, true, { LA: 'S-1-5-21-100-200-300-500' }), false)
  for (const changed of [
    'D:AI(A;ID;FA;;;S-1-1-0)', `D:AI(A;ID;FA;;;${sid})(A;ID;FR;;;WD)`, `D:AI(D;ID;FR;;;${sid})`, `D:AI(A;ID;FR;;;${sid})`,
    `D:AI(A;OICI;FA;;;${sid})`, `D:AI(A;ID;FA;;;${sid})(A;ID;FA;;;SY)`, 'D:NO_ACCESS_CONTROL', 'D:P', '', `O:${sid}G:SYD:AI(A;ID;FA;;;${sid})`,
  ]) assert.equal(isPrivateRuntimeDacl(changed, sid, false), false, changed)
  for (const changed of [`D:AI(A;OICI;FA;;;${sid})`, `D:PAI(A;ID;FA;;;${sid})`, `D:PAI(A;OICIID;FA;;;${sid})`, `D:PAI(A;OI;FA;;;${sid})`]) assert.equal(isPrivateRuntimeDacl(changed, sid, true), false, changed)
  assert.equal(isPrivateRuntimeDacl(`D:AI(A;ID;FA;;;${sid})`, 'not-a-sid', false), false)
})

test('Windows page token writes explicitly own a new file before they read its access list or write the token', { skip: process.platform !== 'win32' && 'Windows token owner only', timeout: 40_000 }, async () => {
  const board = serveIn()
  const preload = join(board.dir, 'new-file-order.cjs')
  const marker = join(board.dir, 'new-file-owner-set')
  writeFileSync(preload, `const cp = require('node:child_process'); const fs = require('node:fs'); const original = cp.execFileSync
const target = ${JSON.stringify(board.served)}.toLowerCase(); const marker = ${JSON.stringify(marker)}
let owned = false
cp.execFileSync = (file, args, options) => {
  if (/icacls\\.exe$/i.test(String(file)) && String(args[0]).toLowerCase() === target) {
    if (args.includes('/setowner')) { owned = true; fs.writeFileSync(marker, 'set before the access list is read and the token written') }
    if (args.includes('/save') && !owned) fs.writeFileSync(marker + '.read-first', 'the access list was read before the owner was set')
    if (fs.statSync(args[0]).size !== 0) fs.writeFileSync(marker + '.token-first', 'the token was written before the file was checked')
  }
  // The new file is checked without PowerShell.
  if (/powershell\\.exe$/i.test(String(file)) && String(options?.env?.AGENT_BOARD_RUNTIME_ACL_PATH).toLowerCase().includes(target)) fs.writeFileSync(marker + '.powershell', 'unexpected')
  return original(file, args, options)
}
require('node:module').syncBuiltinESMExports()
`)
  board.env.NODE_OPTIONS = `--require ${JSON.stringify(preload)}`
  let url = null
  try {
    url = board.urlOf(await board.serve(['--quiet-board']))
    assert.ok(url)
    assert.equal(readFileSync(marker, 'utf8'), 'set before the access list is read and the token written')
    for (const late of ['.read-first', '.token-first', '.powershell']) assert.ok(!existsSync(marker + late), late)
    assert.equal(JSON.parse(readFileSync(board.served, 'utf8')).url, url)
  } finally { await board.end([url]) }
})

// An AI whose sandbox writes only inside its workspace is refused the address folder: the line says so
// and names the way out, instead of saying the file could not be protected.
test('Windows page start refused access to its address folder says this AI cannot write there', { skip: process.platform !== 'win32' && 'Windows ACLs only', timeout: 60_000 }, async () => {
  const board = serveIn()
  const folder = join(board.env.XDG_RUNTIME_DIR, 'agent-board')
  const preload = join(board.dir, 'folder-refused.cjs')
  writeFileSync(preload, `const fs = require('node:fs'); const original = fs.mkdirSync
fs.mkdirSync = (path, ...rest) => { if (String(path).toLowerCase() === ${JSON.stringify(folder.toLowerCase())}) throw Object.assign(new Error('synthetic sandbox denial'), { code: 'EPERM' }); return original(path, ...rest) }
require('node:module').syncBuiltinESMExports()
`)
  board.env.NODE_OPTIONS = `--require ${JSON.stringify(preload)}`
  try {
    for (const mode of ['--serve', '--serve-child']) {
      const ran = spawnSync(process.execPath, [board.script, mode, '--no-open', '--quiet-board'], { env: board.env, encoding: 'utf8', timeout: 20_000 })
      assert.equal(ran.status, 1, ran.stderr)
      assert.equal(mode === '--serve-child' ? ran.stderr.trim() : ran.stdout.trim(), EN.serveRuntimeDenied)
      assert.ok(!(ran.stdout + ran.stderr).includes(board.dir) && !(ran.stdout + ran.stderr).includes('http:'))
      assert.ok(!existsSync(board.served))
    }
  } finally { await board.end([]) }
})

test('the refused-access line exists in every language and is not the protect-the-file line', () => {
  assert.match(EN.serveRuntimeDenied, /sandbox can't write/)
  for (const words of [EN, ZH_TW, ZH_CN]) {
    assert.ok(words.serveRuntimeDenied && words.serveRuntimeDenied !== words.serveRuntimePrivate)
    assert.ok(!words.serveRuntimeDenied.includes(words.serveRuntimePrivate), 'the parent tells the two apart by what the child prints')
  }
})

// The server child used to stop without a word here, so the command could only say the server
// did not start; it now names the check that refused (#799).
test('Windows page start discards a new address file whose owner cannot be set or whose access list is not private, and says why', { skip: process.platform !== 'win32' && 'Windows ACLs only', timeout: 60_000 }, async () => {
  for (const fault of ['owner', 'access', 'timeout']) {
    const board = serveIn()
    const preload = join(board.dir, `new-file-${fault}.cjs`)
    writeFileSync(preload, `const cp = require('node:child_process'); const original = cp.execFileSync
const target = ${JSON.stringify(board.served)}.toLowerCase()
cp.execFileSync = (file, args, options) => {
  const isNewFile = /icacls\\.exe$/i.test(String(file)) && String(args[0]).toLowerCase() === target && args.includes('/setowner')
  if (isNewFile && ${fault === 'owner'}) throw Object.assign(new Error('synthetic owner denial'), { code: 'EACCES' })
  if (isNewFile && ${fault === 'timeout'}) throw Object.assign(new Error('synthetic owner time-out'), { code: 'ETIMEDOUT', signal: 'SIGTERM' })
  const result = original(file, args, options)
  // As if the filesystem had not inherited the private list.
  if (isNewFile && ${fault === 'access'}) original(file, [args[0], '/grant', '*S-1-1-0:R', '/L'], options)
  return result
}
require('node:module').syncBuiltinESMExports()
`)
    board.env.NODE_OPTIONS = `--require ${JSON.stringify(preload)}`
    try {
      const ran = spawnSync(process.execPath, [board.script, '--serve', '--no-open', '--quiet-board'], { env: board.env, encoding: 'utf8', timeout: 30_000 })
      assert.equal(ran.stdout.trim(), EN.serveFailed(fault === 'timeout' ? EN.serveRuntimeCheckTimeout : EN.serveRuntimePrivate), fault)
      assert.equal(ran.status, 1, `a --serve that started no page exits non-zero (#1292): ${fault}`)
      assert.ok(!existsSync(board.served), 'the empty file is discarded')
      assert.deepEqual(readdirSync(join(board.env.XDG_RUNTIME_DIR, 'agent-board')), [], fault)
      assert.ok(!ran.stdout.includes('http:'))
    } finally { await board.end([]) }
  }
})

test('Windows page access lists are saved inside the private runtime folder and the scratch folder is removed afterwards', { skip: process.platform !== 'win32' && 'Windows ACLs only', timeout: 60_000 }, async () => {
  const board = serveIn()
  const preload = join(board.dir, 'acl-save-targets.cjs')
  const log = join(board.dir, 'acl-save-targets.log')
  writeFileSync(preload, `const cp = require('node:child_process'); const fs = require('node:fs'); const original = cp.execFileSync
cp.execFileSync = (file, args, options) => {
  if (/icacls\\.exe$/i.test(String(file)) && args.includes('/save')) fs.appendFileSync(${JSON.stringify(log)}, args[args.indexOf('/save') + 1] + '\\n')
  return original(file, args, options)
}
require('node:module').syncBuiltinESMExports()
`)
  board.env.NODE_OPTIONS = `--require ${JSON.stringify(preload)}`
  const folder = resolve(join(board.env.XDG_RUNTIME_DIR, 'agent-board'))
  let url = null
  try {
    url = board.urlOf(await board.serve(['--quiet-board']))
    assert.ok(url)
    // The second start reads the running page's address file back, which saves its list again.
    assert.equal(board.urlOf(await board.serve(['--quiet-board'])), url)
    const saves = readFileSync(log, 'utf8').split('\n').filter(Boolean)
    assert.ok(saves.length >= 2, `${saves.length} saves`)
    const messages = basename(board.served).replace(/\.json$/, '-messages')
    const prefixes = [folder, join(folder, messages)].map(dir => `${dir.toLowerCase()}${sep}.acl-`)
    for (const saved of saves) {
      // %TEMP% grants modify to other accounts on this computer; the private folders do not.
      assert.ok(prefixes.some(prefix => saved.toLowerCase().startsWith(prefix)), saved)
      assert.ok(!saved.toLowerCase().startsWith(resolve(board.env.TEMP).toLowerCase()), saved)
    }
    assert.deepEqual(readdirSync(folder).sort(), [messages, basename(board.served)].sort(), 'no scratch folder is left behind')
    assert.ok(!readdirSync(join(folder, messages)).some(name => name.startsWith('.acl-')), 'no message scratch file is left behind')
  } finally { await board.end([url]) }
})

test('a Windows page start leaves its new address file and its folder owned by this account', { skip: process.platform !== 'win32' && 'Windows token owner only', timeout: 40_000 }, async () => {
  const board = serveIn()
  let url = null
  try {
    url = board.urlOf(await board.serve(['--quiet-board']))
    assert.ok(url)
    // A new file's owner is taken from the token, and an elevated one (a CI runner) defaults it to
    // the Administrators group. The page start sets the owner and does not read it back, so this
    // is where a start that stopped setting it shows.
    for (const target of [board.served, join(board.env.XDG_RUNTIME_DIR, 'agent-board')]) {
      const acl = windowsAcl(target, board.env)
      assert.equal(acl.OwnerSid, acl.CurrentSid, target)
    }
  } finally { await board.end([url]) }
})

// Helper for #1674: runs a board command inside a Windows Job Object configured with
// JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE (0x2000) and no breakaway flags, then lets the wrapper
// exit so Windows closes the job handle and terminates anything left inside it.
const runInWindowsKillOnCloseJob = (board, commandArgs, env, { nestedZeroFlagsChild = false } = {}) => {
  const resultFile = join(board.dir, `job-result-${Math.random().toString(16).slice(2)}.txt`)
  const quoted = value => `"${String(value).replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`
  const system = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32')
  const innerSetup = !nestedZeroFlagsChild ? [] : [
    `$inner = $k32::CreateJobObjectW([IntPtr]::Zero, $null)`,
    `if ($inner -eq [IntPtr]::Zero) { throw 'CreateJobObjectW inner failed' }`,
    `if (-not $k32::AssignProcessToJobObject($inner, [Diagnostics.Process]::GetCurrentProcess().Handle)) { throw 'AssignProcessToJobObject inner failed' }`,
  ]
  const psScript = [
    `$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'; $PSModuleAutoLoadingPreference = 'None'`,
    `$ab = [AppDomain]::CurrentDomain.DefineDynamicAssembly([Reflection.AssemblyName]::new('TestJob'), [Reflection.Emit.AssemblyBuilderAccess]::Run)`,
    `$mb = $ab.DefineDynamicModule('M')`,
    `$tb = $mb.DefineType('K32', 'Public, Abstract, Sealed')`,
    `$cc = [Runtime.InteropServices.CallingConvention]::Winapi; $cs = [Runtime.InteropServices.CharSet]::Unicode`,
    `foreach ($sp in @(`,
    `  @('CreateJobObjectW', [IntPtr], @([IntPtr], [string])),`,
    `  @('SetInformationJobObject', [bool], @([IntPtr], [int], [IntPtr], [int])),`,
    `  @('AssignProcessToJobObject', [bool], @([IntPtr], [IntPtr]))`,
    `)) {`,
    `  $m = $tb.DefinePInvokeMethod($sp[0], 'kernel32.dll', 'Public, Static, PinvokeImpl', [Reflection.CallingConventions]::Standard, $sp[1], $sp[2], $cc, $cs)`,
    `  $m.SetImplementationFlags([Reflection.MethodImplAttributes]::PreserveSig)`,
    `}`,
    `$k32 = $tb.CreateType()`,
    `$job = $k32::CreateJobObjectW([IntPtr]::Zero, $null)`,
    `if ($job -eq [IntPtr]::Zero) { throw 'CreateJobObjectW failed' }`,
    `$extLen = if ([IntPtr]::Size -eq 8) { 144 } else { 112 }`,
    `$buf = [Runtime.InteropServices.Marshal]::AllocHGlobal($extLen)`,
    `for ($i = 0; $i -lt $extLen; $i += 4) { [Runtime.InteropServices.Marshal]::WriteInt32($buf, $i, 0) }`,
    `[Runtime.InteropServices.Marshal]::WriteInt32($buf, 16, 0x2000)`,
    `if (-not $k32::SetInformationJobObject($job, 9, $buf, $extLen)) { throw 'SetInformationJobObject failed' }`,
    `[Runtime.InteropServices.Marshal]::FreeHGlobal($buf)`,
    `if (-not $k32::AssignProcessToJobObject($job, [Diagnostics.Process]::GetCurrentProcess().Handle)) { throw 'AssignProcessToJobObject failed' }`,
    ...innerSetup,
    `$psi = [Diagnostics.ProcessStartInfo]::new($env:TEST_JOB_NODE)`,
    `$psi.Arguments = $env:TEST_JOB_ARGS`,
    `$psi.WorkingDirectory = $env:TEST_JOB_CWD`,
    `$psi.UseShellExecute = $false`,
    `$psi.RedirectStandardOutput = $true`,
    `$psi.RedirectStandardError = $true`,
    `$psi.CreateNoWindow = $true`,
    `$proc = [Diagnostics.Process]::Start($psi)`,
    `$errTask = $proc.StandardError.ReadToEndAsync()`,
    `$stdout = $proc.StandardOutput.ReadToEnd()`,
    `$stderr = $errTask.GetAwaiter().GetResult()`,
    `$proc.WaitForExit()`,
    `$b64Out = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($stdout))`,
    `$b64Err = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($stderr))`,
    `[System.IO.File]::WriteAllText($env:TEST_JOB_OUT, "$($proc.ExitCode)|$b64Out|$b64Err")`,
  ].join('\n')
  execFileSync(join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe'), [
    '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(psScript, 'utf16le').toString('base64'),
  ], {
    env: {
      ...env,
      TEST_JOB_NODE: process.execPath,
      TEST_JOB_ARGS: [board.script, ...commandArgs].map(quoted).join(' '),
      TEST_JOB_CWD: board.dir,
      TEST_JOB_OUT: resultFile,
    },
    windowsHide: true,
    timeout: 30_000,
  })
  const [codeStr, outB64, errB64] = readFileSync(resultFile, 'utf8').split('|')
  return {
    status: Number(codeStr),
    stdout: Buffer.from(outB64 ?? '', 'base64').toString('utf8'),
    stderr: Buffer.from(errB64 ?? '', 'base64').toString('utf8'),
  }
}

test('#1674: a Windows board server started inside a kill-on-close job (including nested jobs) outlives command exit, or refuses plainly even if readiness races check', { skip: process.platform !== 'win32' && 'Windows job objects only', timeout: 90_000 }, async () => {
  for (const words of [EN, ZH_TW, ZH_CN]) {
    assert.ok(words.serveJobLocked && !words.serveFailed(words.serveJobLocked).includes('Opened Agent Board') && !words.serveFailed(words.serveJobLocked).includes('http:'))
  }
  const board = serveIn()
  let url = null
  let nestedUrl = null
  try {
    const alive = runInWindowsKillOnCloseJob(board, ['--serve', '--no-open', '--quiet-board'], board.env)
    assert.equal(alive.status, 0, alive.stderr)
    url = board.urlOf(alive.stdout)
    assert.ok(url, alive.stdout)
    await new Promise(done => setTimeout(done, 1200))
    const page = await fetch(url)
    assert.equal(page.status, 200, 'board page still answers after the command job closes')

    // Nested job: inner job has LimitFlags=0 inside an outer 0x2000 kill-on-close job.
    const nested = serveIn()
    try {
      const escaped = runInWindowsKillOnCloseJob(nested, ['--serve', '--no-open', '--quiet-board'], nested.env, { nestedZeroFlagsChild: true })
      assert.equal(escaped.status, 0, escaped.stderr)
      nestedUrl = nested.urlOf(escaped.stdout)
      assert.ok(nestedUrl, escaped.stdout)
      await new Promise(done => setTimeout(done, 1200))
      assert.equal((await fetch(nestedUrl)).status, 200, 'board page outlives nested inner=0 outer=0x2000 job close')
    } finally { await nested.end(nestedUrl ? [nestedUrl] : []) }

    // When escape is blocked inside either direct or nested kill-on-close jobs, --serve and --html
    // fail honestly without leaving a doomed server or printing an Opened Agent Board / URL line,
    // even when the launcher containment check is delayed until after the trapped child writes ready.
    const locked = serveIn()
    try {
      const blockedEnv = { ...locked.env, AGENT_BOARD_TEST_NO_JOB_ESCAPE: '1' }
      for (const [label, opts, extraEnv] of [
        ['direct', {}, blockedEnv],
        ['nested', { nestedZeroFlagsChild: true }, blockedEnv],
      ]) {
        for (const flag of ['--serve', '--html']) {
          const stopped = runInWindowsKillOnCloseJob(locked, [flag, '--quiet-board'], extraEnv, opts)
          assert.equal(stopped.status, 1, `${label}/${flag}: ${stopped.stderr}`)
          assert.equal(stopped.stdout.trim(), EN.serveFailed(EN.serveJobLocked), `${label}/${flag}`)
          assert.ok(!stopped.stdout.includes('Opened Agent Board') && !stopped.stdout.includes('http:'), stopped.stdout)
          assert.ok(!existsSync(locked.served), `${label}/${flag}: no doomed address file left`)
        }
      }
      const delayPreload = join(locked.dir, 'delay-launcher-check.cjs')
      const needle = 'if($nj -and -not $ia -and (-not $started.HasExited) -and ((& $ij $started.Id)'
      writeFileSync(delayPreload, `const cp = require('node:child_process')
const orig = cp.spawn
cp.spawn = function (file, args, options) {
  if (/(?:^|[\\\\/])powershell(?:\\.exe)?$/i.test(String(file)) && Array.isArray(args)) {
    const at = args.indexOf('-EncodedCommand')
    if (at >= 0) {
      const cmd = Buffer.from(args[at + 1], 'base64').toString('utf16le')
      if (cmd.includes('--serve-child')) {
        if (!cmd.includes(${JSON.stringify(needle)})) throw new Error('delay-launcher-check patch did not match')
        const patched = cmd.replace(${JSON.stringify(needle)}, '[Threading.Thread]::Sleep(1200); ' + ${JSON.stringify(needle)})
        const copy = [...args]
        copy[at + 1] = Buffer.from(patched, 'utf16le').toString('base64')
        return orig.call(this, file, copy, options)
      }
    }
  }
  return orig.apply(this, arguments)
}
require('node:module').syncBuiltinESMExports()
`)
      const raceEnv = { ...blockedEnv, NODE_OPTIONS: `--require ${JSON.stringify(delayPreload)}` }
      const raced = runInWindowsKillOnCloseJob(locked, ['--serve', '--no-open', '--quiet-board'], raceEnv)
      assert.equal(raced.status, 1, `race: ${raced.stderr}`)
      assert.equal(raced.stdout.trim(), EN.serveFailed(EN.serveJobLocked))
      assert.ok(!raced.stdout.includes('http:'), 'ready file written before containment kill never leaks a URL')
      assert.ok(!existsSync(locked.served), 'trapped child address file is removed')
    } finally { await locked.end([]) }
  } finally { await board.end([url]) }
})

test('server memory arguments retain explicit heap choices and ignore unrelated Node flags', () => {
  assert.deepEqual(serverMemoryArgs([], ''), ['--optimize-for-size'])
  assert.deepEqual(serverMemoryArgs(['--inspect=0', '--require', '--max-semi-space-size=8'], ''), ['--optimize-for-size'])
  const explicit = ['--inspect=0', '--max_old_space_size', '128', '--heap-growing-percent=30']
  assert.deepEqual(serverMemoryArgs(explicit, '--max-semi-space-size=8'), ['--max_old_space_size', '128', '--heap-growing-percent=30'])
  assert.deepEqual(explicit, ['--inspect=0', '--max_old_space_size', '128', '--heap-growing-percent=30'])
  for (const options of ['--max-semi-space-size=8', '--max_old_space_size 128', '"--max-heap-size=128"', '--max-old-space-size-percentage=25']) assert.deepEqual(serverMemoryArgs([], options), [])
  for (const argument of ['--no-optimize-for-size', '--nooptimize-for-size', '--nooptimize_for_size']) assert.deepEqual(serverMemoryArgs([argument], ''), [argument])
  assert.deepEqual(serverMemoryArgs([], '--require "a path/--max-old-space-size.cjs"'), ['--optimize-for-size'])
})

test('on Linux the page server starts with two malloc arenas unless the account chose a number, and drops the setting once started', () => {
  const linux = serverMemoryEnv({ PATH: '/bin' }, 'linux')
  assert.equal(linux.MALLOC_ARENA_MAX, '2')
  assert.equal(linux.PATH, '/bin')
  assert.deepEqual(serverMemoryEnv({ MALLOC_ARENA_MAX: '8' }, 'linux'), { MALLOC_ARENA_MAX: '8' })
  for (const platform of ['win32', 'darwin']) assert.deepEqual(serverMemoryEnv({ PATH: '/bin' }, platform), { PATH: '/bin' })
  dropServerMemoryEnv(linux)
  assert.deepEqual(linux, { PATH: '/bin' })
  const chosen = { MALLOC_ARENA_MAX: '8' }
  dropServerMemoryEnv(chosen)
  assert.deepEqual(chosen, { MALLOC_ARENA_MAX: '8' })
})

test('a background page uses its memory policy without changing the account\'s Node options', { timeout: 40_000 }, async () => {
  const board = serveIn()
  const preload = join(board.dir, 'runtime.cjs')
  const received = join(board.dir, 'runtime.json')
  const later = join(board.dir, 'runtime-later.json')
  // The arena setting as the child starts (glibc reads it then), and when the page serves its first request.
  writeFileSync(preload, `if (process.argv.includes('--serve-child')) { const fs = require('node:fs'); const http = require('node:http'); fs.writeFileSync(${JSON.stringify(received)}, JSON.stringify({ argv: process.execArgv, options: process.env.NODE_OPTIONS, arena: process.env.MALLOC_ARENA_MAX ?? null })); const emit = http.Server.prototype.emit; http.Server.prototype.emit = function (event, ...rest) { if (event === 'request' && !fs.existsSync(${JSON.stringify(later)})) fs.writeFileSync(${JSON.stringify(later)}, JSON.stringify({ arena: process.env.MALLOC_ARENA_MAX ?? null })); return emit.call(this, event, ...rest) } }\n`)
  board.env.NODE_OPTIONS = `--require ${JSON.stringify(preload)}`
  delete board.env.MALLOC_ARENA_MAX
  let url = null
  try {
    url = board.urlOf(await board.serve(['--quiet-board']))
    assert.ok(url)
    const runtime = JSON.parse(readFileSync(received, 'utf8'))
    assert.deepEqual(runtime.argv, ['--optimize-for-size'])
    assert.equal(runtime.options, board.env.NODE_OPTIONS)
    assert.equal(runtime.arena, process.platform === 'linux' ? '2' : null)
    const response = await fetch(new URL('/api/board', url), { headers: { 'x-board-token': new URL(url).searchParams.get('t') } })
    assert.equal(response.status, 200)
    await response.arrayBuffer()
    // Programs the page starts get the account's environment, not the page's arena limit.
    assert.equal(JSON.parse(readFileSync(later, 'utf8')).arena, null)
  } finally { await board.end([url]) }
})

test('a background page preserves explicit heap settings from the caller and the environment', { timeout: 60_000 }, async () => {
  for (const variant of [
    { argv: ['--max-semi-space-size=8'], options: '', expected: ['--max-semi-space-size=8'] },
    { argv: [], options: '--max-semi-space-size=8', expected: [] },
    { argv: ['--nooptimize-for-size'], options: '', expected: ['--nooptimize-for-size'] },
  ]) {
    const board = serveIn()
    const preload = join(board.dir, 'runtime.cjs')
    const received = join(board.dir, 'runtime.json')
    writeFileSync(preload, `if (process.argv.includes('--serve-child')) require('node:fs').writeFileSync(${JSON.stringify(received)}, JSON.stringify({ argv: process.execArgv, options: process.env.NODE_OPTIONS }))\n`)
    board.env.NODE_OPTIONS = `--require ${JSON.stringify(preload)} ${variant.options}`.trim()
    let url = null
    try {
      const out = await new Promise((done, fail) => execFile(process.execPath, [...variant.argv, board.script, '--serve', '--no-open', '--quiet-board'], { env: board.env, encoding: 'utf8', timeout: 20_000 }, (error, stdout) => error ? fail(error) : done(stdout)))
      url = board.urlOf(out)
      assert.ok(url)
      const runtime = JSON.parse(readFileSync(received, 'utf8'))
      assert.deepEqual(runtime.argv, variant.expected)
      assert.equal(runtime.options, board.env.NODE_OPTIONS)
    } finally { await board.end([url]) }
  }
})

// A port nothing listens on.
const freePort = () =>
  new Promise(done => {
    const server = createNetServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => done(port))
    })
  })

test('--serve with a different idle preference reuses the running page and reports its effective timeout', { timeout: 60_000 }, async () => {
  for (const [initial, next, expected, note] of [
    [[], ['--idle-minutes', '30'], 0, 'The local board stays running.'],
    [['--idle-minutes', '30'], [], 1_800_000, 'close after 30 minutes unused'],
  ]) {
    const board = serveIn()
    const urls = []
    try {
      const first = board.urlOf(await board.serve(initial))
      urls.push(first)
      assert.ok(first)
      const before = readFileSync(board.served, 'utf8')
      const again = await board.serve(next)
      const second = board.urlOf(again)
      urls.push(second)
      assert.equal(second, first, again)
      assert.equal(readFileSync(board.served, 'utf8'), before)
      const url = new URL(first)
      const ping = await fetch(new URL('/api/ping', url), { headers: { 'x-board-token': url.searchParams.get('t') }, signal: AbortSignal.timeout(5000) })
      assert.equal((await ping.json()).idleMs, expected)
      assert.ok(again.includes(note), again)
      // The address stays the last line, and the same idle time asked again prints no note.
      const againOpen = board.openUrlOf(again)
      assert.ok(againOpen, again)
      assert.ok(again.trimEnd().split(/\r?\n/).at(-1).includes(againOpen), again)
      assert.doesNotMatch(again, /\?t=/)
      const same = await board.serve(initial)
      assert.equal(board.urlOf(same), first, same)
      assert.ok(!/stays running|close after/.test(same), same)
    } finally { await board.end(urls) }
  }
})

test('--serve with an idle time that is not a number starts no page', { timeout: 60_000 }, async () => {
  const board = serveIn()
  try {
    for (const extra of [['--idle-minutes', 'abc'], ['--idle-minutes']]) {
      const ran = spawnSync(process.execPath, [board.script, '--serve', '--no-open', ...extra], { env: board.env, encoding: 'utf8', timeout: 20_000 })
      assert.notEqual(ran.status, 0, extra.join(' '))
      assert.match(ran.stderr, /INVALID_IDLE_MINUTES/)
      assert.ok(!existsSync(board.served), extra.join(' '))
    }
  } finally { await board.end([]) }
})

test('--serve with a stale time that is not a positive number exits non-zero with INVALID_STALE_MS', { timeout: 60_000 }, async () => {
  const board = serveIn()
  try {
    for (const extra of [['--stale-ms', 'abc'], ['--stale-ms', '0'], ['--stale-ms', '-1'], ['--stale-ms']]) {
      const ran = spawnSync(process.execPath, [board.script, '--serve', '--no-open', ...extra], { env: board.env, encoding: 'utf8', timeout: 20_000 })
      assert.notEqual(ran.status, 0, extra.join(' '))
      assert.match(ran.stderr, /INVALID_STALE_MS/)
      assert.ok(!existsSync(board.served), extra.join(' '))
    }
  } finally { await board.end([]) }
})

test('--serve forwards --stale-ms to the background browser child', { timeout: 60_000 }, async () => {
  const board = serveIn()
  let url = null
  try {
    url = board.urlOf(await board.serve(['--quiet-board', '--stale-ms', '300000']))
    assert.ok(url)
    const res = await fetch(`http://127.0.0.1:${new URL(url).port}/api/ping`, { headers: { 'x-board-token': new URL(url).searchParams.get('t') } })
    assert.equal(res.status, 200)
    const json = await res.json()
    assert.equal(json.staleMs, 300000)
  } finally { await board.end([url]) }
})

test('a page started with --progress-file shows that board, not the default one', { timeout: 60_000 }, async () => {
  const board = serveIn()
  const other = join(board.dir, 'other')
  mkdirSync(other)
  const custom = join(other, 'progress.md')
  writeFileSync(custom, `# Progress\n\n## custom-board\n### Custom board work\n- [ ] A custom step\n`)
  const elsewhere = join(board.dir, 'elsewhere')
  mkdirSync(elsewhere)
  const titlesOf = async url => {
    const res = await fetch(`http://127.0.0.1:${new URL(url).port}/api/board`, { headers: { 'x-board-token': new URL(url).searchParams.get('t') } })
    assert.equal(res.status, 200)
    const model = (await res.json()).model
    // Rows and the questions the page asks: the default board's waiting session shows
    // only as a question ("Per-key limit"), never as a row, so both must be checked.
    return {
      rows: [...model.groups.flatMap(group => group.rows), ...model.stopped].map(row => row.title),
      asks: model.asks.map(ask => ask.text),
    }
  }
  let url = null
  try {
    url = board.urlOf(await board.serve(['--quiet-board', '--progress-file', custom]))
    assert.ok(url)
    const shown = await titlesOf(url)
    assert.ok(shown.rows.includes('Custom board work'), JSON.stringify(shown))
    assert.ok(!shown.rows.includes('Rate-limit the public endpoints'), JSON.stringify(shown))
    assert.ok(!shown.asks.includes('Per-key limit'), JSON.stringify(shown))
    // A relative path given from another folder resolves the same way: the parent
    // resolves it before handing it to the child, which runs in the board's folder.
    const out = await new Promise((done, fail) => execFile(process.execPath, [board.script, '--serve', '--no-open', '--quiet-board', '--progress-file', '../other/progress.md'], { env: board.env, cwd: elsewhere, encoding: 'utf8', timeout: 20_000 }, (error, stdout) => (error ? fail(error) : done(stdout))))
    const same = board.urlOf(out)
    assert.ok(same, out)
    const again = await titlesOf(same)
    assert.ok(again.rows.includes('Custom board work'), JSON.stringify(again))
    assert.ok(!again.rows.includes('Rate-limit the public endpoints'), JSON.stringify(again))
    assert.ok(!again.asks.includes('Per-key limit'), JSON.stringify(again))
    url = same
  } finally {
    // The custom board's address file is not the fixture's default one; close its page
    // and wait for its server to exit before the fixture folder is removed (on Windows
    // the server holds its working folder).
    const customServed = servedAt(join(board.dir, 'run'), custom)
    const record = existsSync(customServed) ? JSON.parse(readFileSync(customServed, 'utf8')) : null
    if (url !== null) {
      const { port, searchParams } = new URL(url)
      await new Promise(done => {
        const req = request({ host: '127.0.0.1', port, method: 'POST', path: '/api/close', headers: { host: `127.0.0.1:${port}`, 'x-board-token': searchParams.get('t'), 'content-type': 'application/json' } }, res => res.resume().on('end', done))
        req.on('error', done)
        req.end('{}')
      })
    }
    for (let tries = 0; existsSync(customServed) && tries < 50; tries++) await new Promise(done => setTimeout(done, 100))
    const pid = record?.pid
    if (typeof pid === 'number' && pid !== process.pid) {
      const alive = () => { try { process.kill(pid, 0); return true } catch { return false } }
      for (let tries = 0; alive() && tries < 50; tries++) await new Promise(done => setTimeout(done, 100))
    }
    await board.end([])
  }
})

test('running page reuses server when timeout matches and restarts when requested stale timeout differs', { timeout: 60_000 }, async () => {
  const board = serveIn()
  let url1 = null
  let url2 = null
  try {
    url1 = board.urlOf(await board.serve(['--quiet-board', '--stale-ms', '300000']))
    assert.ok(url1)
    const same = board.urlOf(await board.serve(['--quiet-board', '--stale-ms', '300000']))
    assert.equal(same, url1)
    url2 = board.urlOf(await board.serve(['--quiet-board', '--stale-ms', '600000']))
    assert.ok(url2)
    assert.notEqual(url2, url1)
    const res = await fetch(`http://127.0.0.1:${new URL(url2).port}/api/ping`, { headers: { 'x-board-token': new URL(url2).searchParams.get('t') } })
    const json = await res.json()
    assert.equal(json.staleMs, 600000)
  } finally { await board.end([url1, url2]) }
})

// The two runs may or may not meet halfway (one can find the other's page already written); the
// server started by hand always meets a page that is there.
test('two --serve run at the same moment open one page between them, and a server started while it runs stops at once', { timeout: 60_000 }, async () => {
  const board = serveIn()
  const urls = []
  try {
    const outs = await Promise.all([board.serve(), board.serve()])
    urls.push(...outs.map(board.urlOf))
    assert.ok(urls[0], outs[0])
    assert.equal(urls[1], urls[0], outs[1])
    // The default hub refuses a second live owner before it can touch the address file.
    const late = spawnSync(process.execPath, [board.script, '--serve-child'], { env: board.env, encoding: 'utf8', timeout: 10_000 })
    assert.equal(late.status, 1)
    assert.equal(late.stdout, '')
    assert.match(late.stderr, /MESSAGE_STORE_IN_USE/)
    assert.equal(JSON.parse(readFileSync(board.served, 'utf8')).url, urls[0])
  } finally {
    await board.end(urls)
  }
})

// Three starts at once on a new board, fresh each round (#693): each one either opens the page or
// reports the page another start opened. None exits 1 telling the person to fix the question list,
// which is neither read-only nor damaged, and all of them name the same page.
test('three --serve run at once on a new board all report one page, round after round, and none says the question list is read-only or locked (#693)', { timeout: 240_000 }, async () => {
  for (let round = 1; round <= 15; round += 1) {
    const board = serveIn()
    const urls = []
    try {
      const runs = await Promise.all([board.serveFailing(), board.serveFailing(), board.serveFailing()])
      urls.push(...runs.map(run => board.urlOf(run.out)))
      for (const run of runs) {
        assert.doesNotMatch(run.out, /question list/, `round ${round}: ${run.out}`)
        assert.equal(run.status, 0, `round ${round}: ${run.out}`)
      }
      assert.ok(urls[0], `round ${round}: ${runs[0].out}`)
      assert.deepEqual(urls, [urls[0], urls[0], urls[0]], `round ${round}: ${runs.map(run => run.out).join('\n---\n')}`)
    } finally {
      await board.end(urls.filter(Boolean))
    }
  }
})

test('Windows concurrent page startup waits for the winning address to finish publishing', { skip: process.platform !== 'win32' && 'Windows ACLs only', timeout: 60_000 }, async () => {
  const board = serveIn()
  const held = join(board.dir, 'publisher-held')
  const release = join(board.dir, 'publisher-release')
  const lost = join(board.dir, 'publisher-contender-lost')
  const prefix = `import publicationFs340 from 'node:fs'
import publicationCp340 from 'node:child_process'
import { syncBuiltinESMExports as publicationSync340 } from 'node:module'
const publicationOpen340 = publicationFs340.openSync
const publicationClose340 = publicationFs340.closeSync
const publicationWrite340 = publicationFs340.writeFileSync
const publicationRead340 = publicationFs340.readFileSync
const publicationSpawn340 = publicationCp340.spawn
const publicationFds340 = new Map()
let publicationReads340 = 0
publicationCp340.spawn = (command, args, options) => {
  const encoded = args.indexOf('-EncodedCommand')
  const startsChild = args.includes('--serve-child') || (encoded >= 0 && Buffer.from(args[encoded + 1], 'base64').toString('utf16le').includes('--serve-child'))
  if (process.argv.includes('--serve') && startsChild) {
    publicationWrite340(${JSON.stringify(lost)}, 'lost')
    return publicationSpawn340(process.execPath, ['--input-type=module', '-e', 'process.exit(0)'], options)
  }
  return publicationSpawn340(command, args, options)
}
publicationFs340.openSync = (file, flags, ...rest) => {
  const fd = publicationOpen340(file, flags, ...rest)
  if (file === ${JSON.stringify(board.served)}) publicationFds340.set(fd, flags)
  return fd
}
publicationFs340.closeSync = fd => {
  publicationFds340.delete(fd)
  return publicationClose340(fd)
}
publicationFs340.writeFileSync = (file, data, ...rest) => {
  if (process.env.AGENT_BOARD_TEST_PUBLISH_WAIT === '1' && publicationFds340.get(file) === 'wx') {
    publicationWrite340(${JSON.stringify(held)}, 'waiting')
    const until = performance.now() + 15_000
    while (!publicationFs340.existsSync(${JSON.stringify(release)})) {
      if (performance.now() >= until) throw new Error('FIXTURE_PUBLISH_TIMEOUT')
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200)
  }
  return publicationWrite340(file, data, ...rest)
}
publicationFs340.readFileSync = (file, ...rest) => {
  const value = publicationRead340(file, ...rest)
  if (process.argv.includes('--serve') && publicationFds340.get(file) === 'r' && value.length === 0) {
    publicationReads340 += 1
    if (publicationReads340 === 2) {
      const past = new Date(Date.now() - 11_000)
      publicationFs340.utimesSync(${JSON.stringify(board.served)}, past, past)
      publicationWrite340(${JSON.stringify(release)}, 'publish')
    }
  }
  return value
}
publicationSync340()
`
  writeFileSync(board.script, prefix + readFileSync(board.script, 'utf8'))
  const publisher = spawn(process.execPath, [board.script, '--serve-child'], {
    env: { ...board.env, AGENT_BOARD_TEST_PUBLISH_WAIT: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stderr = ''
  publisher.stderr.setEncoding('utf8')
  publisher.stderr.on('data', chunk => { stderr += chunk })
  const exited = new Promise(done => publisher.once('exit', done))
  const published = new Promise((done, fail) => {
    let out = ''
    publisher.stdout.setEncoding('utf8')
    publisher.stdout.on('data', chunk => {
      out += chunk
      if (out.includes('\n')) done(out.split('\n')[0].trim())
    })
    publisher.once('error', fail)
    exited.then(code => fail(new Error(`the publisher exited with ${code}: ${stderr}`)))
  })
  published.catch(() => undefined)
  let url = null
  try {
    for (let tries = 0; !existsSync(held) && tries < 500; tries++) await delay(20)
    assert.ok(existsSync(held), stderr)
    assert.equal(statSync(board.served).size, 0, 'the winner has reserved the address but has not published a token')
    // The ordinary simultaneous-start test covers a real losing child. Here its exit is
    // controlled so permission-command speed cannot choose the publication handshake.
    // Aging the reservation only after contention covers a cutoff crossed mid-launch.
    const out = await board.serve(['--quiet-board'])
    url = await Promise.race([published, delay(5000).then(() => { throw new Error('the winner did not publish') })])
    assert.ok(existsSync(lost), 'the losing child exited before the winner published')
    assert.ok(existsSync(board.served), 'the in-flight winner must keep its reserved address')
    assert.equal(board.urlOf(out), url, out)
    assert.ok(existsSync(release), 'the winner was held until the launcher reread the still-empty address')
    assert.equal(JSON.parse(readFileSync(board.served, 'utf8')).pid, publisher.pid)
  } finally {
    try {
      writeFileSync(release, 'release')
      await Promise.race([published.catch(() => undefined), delay(5000)])
      await board.end([url])
    } finally {
      if (publisher.exitCode === null) publisher.kill()
      await Promise.race([exited, delay(5000, undefined, { ref: false }).then(() => { throw new Error('the owned publisher did not exit') })])
    }
  }
})

test("the page's address stays out of progress.md's folder, and a file left by a page that is gone does not keep the next one from starting", { timeout: 60_000 }, async () => {
  const board = serveIn()
  const port = await freePort()
  const gone = { pid: deadPid, port, url: `http://127.0.0.1:${port}/?t=gone`, path: board.path, built: '' }
  // Where 0.19.0 kept the address, token and all, and where this copy keeps it.
  const old = join(board.dir, 'progress-serve.json')
  addressFixture(old, JSON.stringify(gone))
  addressFixture(board.served, JSON.stringify(gone))
  const urls = []
  try {
    const first = board.urlOf(await board.serve())
    urls.push(first)
    assert.ok(first)
    assert.ok(!existsSync(old))
    assert.equal(JSON.parse(readFileSync(board.served, 'utf8')).url, first)
    const token = new URL(first).searchParams.get('t')
    for (const entry of readdirSync(board.dir, { withFileTypes: true }).filter(one => one.isFile())) {
      assert.ok(!readFileSync(join(board.dir, entry.name), 'utf8').includes(token), entry.name)
    }
    await board.end([first])
  } catch (error) {
    await board.end(urls)
    throw error
  }
})

test('an address file cut short by a crash is cleared once it is old, and the next --serve starts a page', { timeout: 60_000 }, async () => {
  const board = serveIn()
  addressFixture(board.served, '{"pid": 12')
  const past = new Date(Date.now() - 60_000)
  utimesSync(board.served, past, past)
  const urls = []
  try {
    urls.push(board.urlOf(await board.serve()))
    assert.ok(urls[0])
    assert.equal(JSON.parse(readFileSync(board.served, 'utf8')).url, urls[0])
  } finally {
    await board.end(urls)
  }
  // So is one whose address is not an address.
  const second = serveIn()
  writeFileSync(second.served, JSON.stringify({ pid: 1, port: 1, url: 'x' }))
  utimesSync(second.served, past, past)
  const more = []
  try {
    more.push(second.urlOf(await second.serve()))
    assert.ok(more[0])
  } finally {
    await second.end(more)
  }
})

test('the same progress.md named two ways brings back the same page', { timeout: 60_000 }, async () => {
  const board = serveIn()
  const urls = []
  try {
    urls.push(board.urlOf(await board.serve()))
    assert.ok(urls[0])
    // The board script was written for this file; the person names it again with / for \ and a detour.
    const other = `${board.dir}/run/../progress.md`.replace(/\\/g, '/')
    const again = await new Promise((done, fail) =>
      execFile(process.execPath, [board.script, '--serve', '--no-open'], { env: { ...board.env, CLAUDE_PROGRESS_FILE: other }, encoding: 'utf8', timeout: 20_000 }, (error, out) => (error ? fail(error) : done(out))),
    )
    urls.push(board.urlOf(again))
    assert.equal(urls[1], urls[0], again)
  } finally {
    await board.end(urls)
  }
})

const pause = ms => new Promise(done => setTimeout(done, ms))

// Asks the page at that address to close, and waits for its address file to go.
const closeAt = async (url, served) => {
  const { port, searchParams } = new URL(url)
  await new Promise(done => {
    const req = request({ host: '127.0.0.1', port, method: 'POST', path: '/api/close', headers: { host: `127.0.0.1:${port}`, 'x-board-token': searchParams.get('t'), 'content-type': 'application/json' } }, res => res.resume().on('end', done))
    req.on('error', done)
    req.end('{}')
  })
  for (let tries = 0; existsSync(served) && tries < 50; tries++) await pause(100)
}

// Hold the stand-in until explicit release. Its deadline fails rather than
// manufacturing success while the test is still checking the busy state.
const holdingPage = async signal => {
  const hold = mkdtempSync(join(tmpdir(), 'board-hold-'))
  const stand = join(hold, 'grok-stand-in.mjs')
  const calls = join(hold, 'calls.jsonl')
  const gate = join(hold, 'release')
  writeFileSync(stand, `import { appendFileSync, existsSync } from 'node:fs'
appendFileSync(${JSON.stringify(calls)}, JSON.stringify(process.argv.slice(2)) + '\\n')
const end = Date.now() + 45000
const timer = setInterval(() => {
  if (existsSync(${JSON.stringify(gate)})) { clearInterval(timer); process.stdout.write('Redis it is.\\n', () => process.exit(0)) }
  if (Date.now() > end) { clearInterval(timer); process.stderr.write('FIXTURE_RELEASE_TIMEOUT\\n'); process.exit(1) }
}, 25)
`)
  const agents = { AGENT_BOARD_GROK: stand, AGENT_BOARD_CODEX: stand }
  const board = await page('', agents, ['--allow-resume'])
  const script = join(board.dir, 'agent-board.mjs')
  // Every home and settings folder an agent or the board reads is the fixture's own.
  const homes = ['HOME', 'USERPROFILE', 'TEMP', 'TMP', 'TMPDIR', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME', 'CLAUDE_CONFIG_DIR', 'HERMES_HOME', 'CODEX_HOME', 'GROK_HOME', 'OPENCLAW_STATE_DIR']
  const env = { ...withoutSsh(process.env), ...Object.fromEntries(homes.map(key => [key, board.dir])), CLAUDE_PROGRESS_FILE: '', NO_COLOR: '1', XDG_RUNTIME_DIR: join(board.dir, 'run'), ...agents }
  const ran = () => (existsSync(calls) ? readFileSync(calls, 'utf8').split('\n').filter(Boolean) : [])
  // A condition, not a fixed number of sleeps, advances each phase. The test's existing
  // deadline still bounds a missing signal; cancellation also releases the stand-in below.
  const until = async condition => {
    for (;;) {
      signal.throwIfAborted()
      if (await condition()) return
      await delay(25, undefined, { signal })
    }
  }
  let exit
  board.exited.then(code => { exit = code })
  return {
    board,
    ran,
    started: () => until(() => ran().length > 0),
    // A new copy of the script, as after an update: different release bytes, so --serve means to replace the page.
    update: () => {
      writeFileSync(script, `${readFileSync(script, 'utf8')}\n// synthetic-newer-release\n`)
    },
    // Both streams, so the printed link is read per stream (#1970).
    serve: () => new Promise((done, fail) => execFile(process.execPath, [script, '--serve', '--no-open', '--allow-resume'], { env, encoding: 'utf8', timeout: 30_000 }, (error, stdout, stderr) => (error ? fail(error) : done({ stdout, stderr })))),
    // Lets the reply go, waits until the page has none in flight, and closes it if it is still there.
    stop: async () => {
      writeFileSync(gate, 'go')
      for (let tries = 0; tries < 100; tries++) {
        const ping = await board.call('GET', '/api/ping').catch(() => null)
        if (ping === null || ping.json().sending === 0) break
        await pause(50)
      }
      await board.close()
      rmSync(hold, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    },
    release: async () => {
      writeFileSync(gate, 'go')
      await until(async () => (await board.call('GET', '/api/ping')).json().sending === 0)
      const replies = (await board.call('GET', '/api/board')).json().replies
      assert.equal(replies.length, 1)
      assert.equal(replies[0].ok, true, replies[0].note)
      assert.match(replies[0].note, /Redis it is\./)
    },
    exited: async () => {
      await until(() => exit !== undefined)
      assert.equal(exit, 0)
    },
  }
}

// The send path is tested on the recorded-routes table; the shipped table has no live note for these Codex routes.
const ROUTES_ENV = { AGENT_BOARD_ROUTES: fileURLToPath(new URL('./helpers/recorded-routes.json', import.meta.url)) }

test('an answer key on a route with no live record only copies, even with a connected session (#1351)', { timeout: 60_000 }, async () => {
  const messages = mkdtempSync(join(tmpdir(), 'board-keys-'))
  const board = await page(`
## Demo
<!-- auto session=e5f6a7b8 agent=codex state=waiting updated=RECENT -->
### Ship the docs
- [?] Publish them, OK?
<!-- /auto session=e5f6a7b8 -->
`, {}, ['--messages-dir', messages])
  const env = { ...process.env, CLAUDE_PROGRESS_FILE: '', NO_COLOR: '1', XDG_RUNTIME_DIR: join(board.dir, 'run') }
  try {
    await board.call('POST', '/api/messages/register', { body: { agent: 'codex', session: 'e5f6a7b8', surface: 'CLI', turn: 'turn1' } })
    const out = spawnSync(process.execPath, [join(board.dir, 'agent-board.mjs'), '--keys', 'y'], { env, encoding: 'utf8', timeout: 30_000 }).stdout
    assert.ok(out.includes('copies the answer'), out)
    assert.ok(!out.includes('You answered'), out)
  } finally {
    await board.close()
    rmSync(messages, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('an answer key on the terminal board sends to a connected session through the open page and says what it sent; with the page closed it only copies', { timeout: 60_000 }, async () => {
  const messages = mkdtempSync(join(tmpdir(), 'board-keys-'))
  const board = await page(`
## Demo
<!-- auto session=e5f6a7b8 agent=codex state=waiting updated=RECENT -->
### Ship the docs
- [?] Publish them, OK?
<!-- /auto session=e5f6a7b8 -->
`, ROUTES_ENV, ['--messages-dir', messages])
  const env = { ...process.env, CLAUDE_PROGRESS_FILE: '', NO_COLOR: '1', XDG_RUNTIME_DIR: join(board.dir, 'run') }
  const play = keys => spawnSync(process.execPath, [join(board.dir, 'agent-board.mjs'), '--keys', keys], { env, encoding: 'utf8', timeout: 30_000 }).stdout
  try {
    const registered = (await board.call('POST', '/api/messages/register', { body: { agent: 'codex', session: 'e5f6a7b8', surface: 'CLI', turn: 'turn1' } })).json()
    const sent = play('y')
    assert.ok(sent.includes('You answered “Yes, go ahead”.'), sent)
    const polled = (await board.call('POST', '/api/messages/poll', { body: { connection: registered.id, secret: registered.secret, turn: 'turn1', receive: true } })).json()
    assert.deepEqual(polled.messages.map(message => message.text), ['Yes, go ahead'])
    // With the page gone the key has nowhere to send: it copies, and never says it sent.
    await board.call('POST', '/api/close', { body: {} })
    await board.exited
    const closed = play('y')
    assert.ok(closed.includes('copies the answer'), closed)
    assert.ok(!closed.includes('You answered'), closed)
  } finally {
    await board.close()
    rmSync(messages, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('an answer key the page refuses shows the page note, sends nothing and never says it answered', { timeout: 60_000 }, async () => {
  const messages = mkdtempSync(join(tmpdir(), 'board-keys-'))
  const board = await page(`
## Demo
<!-- auto session=e5f6a7b8 agent=codex state=waiting updated=RECENT -->
### Ship the docs
- [?] Publish them, OK?
<!-- /auto session=e5f6a7b8 -->
`, ROUTES_ENV, ['--messages-dir', messages])
  // A page in front of the real one that refuses every press, as the page does for a line,
  // question or session that no longer matches.
  const front = createServer((req, res) => {
    if (req.url === '/api/act') return req.resume().on('end', () => res.writeHead(409, { 'content-type': 'application/json' }).end(JSON.stringify({ note: 'Synthetic refusal from the page' })))
    const back = request({ host: '127.0.0.1', port: board.port, method: req.method, path: req.url, headers: { ...req.headers, host: `127.0.0.1:${board.port}` }, agent: false }, answer => {
      res.writeHead(answer.statusCode ?? 502, answer.headers)
      answer.pipe(res)
    })
    req.pipe(back)
  })
  await new Promise(done => front.listen(0, '127.0.0.1', done))
  const served = readFileSync(board.served, 'utf8')
  const address = JSON.parse(served)
  const url = new URL(address.url)
  url.port = String(front.address().port)
  writeFileSync(board.served, JSON.stringify({ ...address, url: url.href, ...('port' in address ? { port: Number(url.port) } : {}) }))
  const env = { ...process.env, CLAUDE_PROGRESS_FILE: '', NO_COLOR: '1', XDG_RUNTIME_DIR: join(board.dir, 'run') }
  // Not spawnSync: the page in front answers from this process.
  const play = keys => new Promise(done => execFile(process.execPath, [join(board.dir, 'agent-board.mjs'), '--keys', keys], { env, encoding: 'utf8', timeout: 30_000 }, (_, stdout) => done(stdout)))
  try {
    const registered = (await board.call('POST', '/api/messages/register', { body: { agent: 'codex', session: 'e5f6a7b8', surface: 'CLI', turn: 'turn1' } })).json()
    const refused = await play('y')
    assert.ok(refused.includes('Synthetic refusal from the page'), refused)
    assert.ok(!refused.includes('You answered'), refused)
    const polled = (await board.call('POST', '/api/messages/poll', { body: { connection: registered.id, secret: registered.secret, turn: 'turn1', receive: true } })).json()
    assert.deepEqual(polled.messages, [])
  } finally {
    writeFileSync(board.served, served)
    await new Promise(done => front.close(done))
    await board.close()
    rmSync(messages, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

// A page in front of the real one loses the first answer press's answer after the board stored it: 'drop' closes the
// connection before any answer, 'cut' sends the answer's head and half its body, then closes (#1843, B3.1).
const terminalLostAnswer = async lose => {
  const messages = mkdtempSync(join(tmpdir(), 'board-keys-'))
  const board = await page(`
## Demo
<!-- auto session=e5f6a7b8 agent=codex state=waiting updated=RECENT -->
### Ship the docs
- [?] Publish them, OK?
<!-- /auto session=e5f6a7b8 -->
`, ROUTES_ENV, ['--messages-dir', messages])
  // A page in front of the real one: the first answer press reaches the board, and its answer is lost on the way back.
  const ids = []
  const forward = (req, res, body, isLost) => {
    const back = request({ host: '127.0.0.1', port: board.port, method: req.method, path: req.url, headers: { ...req.headers, host: `127.0.0.1:${board.port}` }, agent: false }, answer => {
      if (isLost && lose === 'drop') return answer.resume().on('end', () => req.socket.destroy())
      if (isLost) {
        const parts = []
        return answer.on('data', part => parts.push(part)).on('end', () => {
          const whole = Buffer.concat(parts)
          res.writeHead(answer.statusCode ?? 502, { ...answer.headers, 'content-length': String(whole.length) })
          res.write(whole.subarray(0, Math.floor(whole.length / 2)), () => setTimeout(() => req.socket.destroy(), 50))
        })
      }
      res.writeHead(answer.statusCode ?? 502, answer.headers)
      answer.pipe(res)
    })
    back.end(body)
  }
  const front = createServer((req, res) => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk)).on('end', () => {
      const body = Buffer.concat(chunks)
      if (req.url === '/api/act') ids.push(JSON.parse(body.toString('utf8')).id)
      forward(req, res, body, req.url === '/api/act' && ids.length === 1)
    })
  })
  await new Promise(done => front.listen(0, '127.0.0.1', done))
  const served = readFileSync(board.served, 'utf8')
  const address = JSON.parse(served)
  const url = new URL(address.url)
  url.port = String(front.address().port)
  writeFileSync(board.served, JSON.stringify({ ...address, url: url.href, ...('port' in address ? { port: Number(url.port) } : {}) }))
  const env = { ...process.env, CLAUDE_PROGRESS_FILE: '', NO_COLOR: '1', XDG_RUNTIME_DIR: join(board.dir, 'run') }
  // Not spawnSync: the page in front answers from this process.
  const play = keys => new Promise(done => execFile(process.execPath, [join(board.dir, 'agent-board.mjs'), '--keys', keys], { env, encoding: 'utf8', timeout: 30_000 }, (_, stdout) => done(stdout)))
  try {
    const registered = (await board.call('POST', '/api/messages/register', { body: { agent: 'codex', session: 'e5f6a7b8', surface: 'CLI', turn: 'turn1' } })).json()
    // The same key twice: the first answer gets no reply, the second is the same message again.
    const out = await play('y y')
    assert.equal(ids.length, 2, out)
    assert.equal(ids[1], ids[0])
    assert.ok(out.includes('You answered “Yes, go ahead”.'), out)
    const polled = (await board.call('POST', '/api/messages/poll', { body: { connection: registered.id, secret: registered.secret, turn: 'turn1', receive: true } })).json()
    assert.deepEqual(polled.messages.map(message => message.text), ['Yes, go ahead'])
  } finally {
    writeFileSync(board.served, served)
    await new Promise(done => front.close(done))
    await board.close()
    rmSync(messages, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
}

test('the terminal board resends a lost answer under the same id', { timeout: 60_000 }, () => terminalLostAnswer('drop'))

test("the terminal board keeps the answer's id when its reply is cut off", { timeout: 60_000 }, () => terminalLostAnswer('cut'))

test('an answer key whose page cannot be reached says it cannot reach the board after its one try, and never that it answered', { timeout: 60_000 }, async () => {
  const messages = mkdtempSync(join(tmpdir(), 'board-keys-'))
  const board = await page(`
## Demo
<!-- auto session=e5f6a7b8 agent=codex state=waiting updated=RECENT -->
### Ship the docs
- [?] Publish them, OK?
<!-- /auto session=e5f6a7b8 -->
`, ROUTES_ENV, ['--messages-dir', messages])
  // A page in front of the real one that drops every press before it reaches the board.
  let presses = 0
  const front = createServer((req, res) => {
    if (req.url === '/api/act') {
      presses += 1
      return req.resume().on('end', () => req.socket.destroy())
    }
    const back = request({ host: '127.0.0.1', port: board.port, method: req.method, path: req.url, headers: { ...req.headers, host: `127.0.0.1:${board.port}` }, agent: false }, answer => {
      res.writeHead(answer.statusCode ?? 502, answer.headers)
      answer.pipe(res)
    })
    req.pipe(back)
  })
  await new Promise(done => front.listen(0, '127.0.0.1', done))
  const served = readFileSync(board.served, 'utf8')
  const address = JSON.parse(served)
  const url = new URL(address.url)
  url.port = String(front.address().port)
  writeFileSync(board.served, JSON.stringify({ ...address, url: url.href, ...('port' in address ? { port: Number(url.port) } : {}) }))
  const env = { ...process.env, CLAUDE_PROGRESS_FILE: '', NO_COLOR: '1', XDG_RUNTIME_DIR: join(board.dir, 'run') }
  // Not spawnSync: the page in front answers from this process.
  const play = keys => new Promise(done => execFile(process.execPath, [join(board.dir, 'agent-board.mjs'), '--keys', keys], { env, encoding: 'utf8', timeout: 30_000 }, (_, stdout) => done(stdout)))
  try {
    const registered = (await board.call('POST', '/api/messages/register', { body: { agent: 'codex', session: 'e5f6a7b8', surface: 'CLI', turn: 'turn1' } })).json()
    const out = await play('y')
    // One try, then the owner's words for it (#1843, B4 answer 3): the board was not reached, and the answer is kept.
    assert.equal(presses, 1, out)
    assert.ok(out.includes(EN.statusUnreachable), out)
    assert.ok(!out.includes('You answered'), out)
    const polled = (await board.call('POST', '/api/messages/poll', { body: { connection: registered.id, secret: registered.secret, turn: 'turn1', receive: true } })).json()
    assert.deepEqual(polled.messages, [])
  } finally {
    writeFileSync(board.served, served)
    await new Promise(done => front.close(done))
    await board.close()
    rmSync(messages, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test("a terminal answer to a question whose page answer is still open is refused with the first one's status", { timeout: 60_000 }, async () => {
  const messages = mkdtempSync(join(tmpdir(), 'board-keys-'))
  const board = await page(`
## Demo
<!-- auto session=e5f6a7b8 agent=codex state=waiting updated=RECENT -->
### Ship the docs
- [?] Publish them, OK?
<!-- /auto session=e5f6a7b8 -->
`, ROUTES_ENV, ['--messages-dir', messages])
  const env = { ...process.env, CLAUDE_PROGRESS_FILE: '', NO_COLOR: '1', XDG_RUNTIME_DIR: join(board.dir, 'run') }
  const play = keys => new Promise(done => execFile(process.execPath, [join(board.dir, 'agent-board.mjs'), '--keys', keys], { env, encoding: 'utf8', timeout: 30_000 }, (_, stdout) => done(stdout)))
  try {
    const registered = (await board.call('POST', '/api/messages/register', { body: { agent: 'codex', session: 'e5f6a7b8', surface: 'CLI', turn: 'turn1' } })).json()
    const ask = (await board.call('GET', '/api/board')).json().model.asks[0]
    const press = { key: ask.key, type: 'message', id: 'AB-PAGE-1', text: 'Yes, from the page', session: ask.session, asked: ask.text, fp: ask.fp, connection: ask.delivery.id, turn: ask.delivery.turn }
    assert.equal((await board.call('POST', '/api/act', { body: press })).status, 200)
    // The receiver takes the page's answer and has said nothing of it yet (#1843, B3.2).
    const polled = (await board.call('POST', '/api/messages/poll', { body: { connection: registered.id, secret: registered.secret, turn: 'turn1', receive: true } })).json()
    assert.deepEqual(polled.messages.map(message => message.id), ['AB-PAGE-1'])
    const out = await play('y')
    // The refusal says another answer went first, with that answer's own status line (#1843, B4).
    assert.ok(out.includes(EN.statusAnswerOpen(EN.statusQueued(EN.statusWhenNow))), out)
    const stored = (await board.call('GET', '/api/board')).json().messaging.messages
    assert.deepEqual(stored.map(one => one.id), ['AB-PAGE-1'])
  } finally {
    await board.close()
    rmSync(messages, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('t on the terminal board archives what finished at once and leaves the work in progress', () => {
  const now = new Date().toISOString().replace(/\.\d+Z$/, 'Z')
  const file = `# Progress

## docs-site
<!-- auto session=c0ffee12 agent=codex state=done updated=${now} -->
### Fix the synthetic typo
- [x] Fix it
<!-- /auto session=c0ffee12 -->

## sample-api
<!-- auto session=e5f6a7b8 agent=codex state=working updated=${now} -->
### Add a synthetic health check
- [~] Write the handler
<!-- /auto session=e5f6a7b8 -->
`
  const ran = chatRun(['--keys', 't'], { file: () => file, inspect: cutFiles })
  assert.equal(ran.status, 0, ran.stderr)
  assert.ok(!ran.board.includes('Fix the synthetic typo'), ran.board)
  assert.ok(ran.archive.includes('Fix the synthetic typo'), ran.archive)
  assert.ok(ran.board.includes('Add a synthetic health check'), ran.board)
})

test('a newer --serve does not start a second page while the page it would replace is sending a reply, shows that page with a note, and replaces it once the reply is in', { timeout: 60_000 }, async t => {
  const held = await holdingPage(t.signal)
  const { board } = held
  const urls = []
  try {
    const drawn = await board.rowOf('Pick the cache')
    const reply = { key: drawn.key, type: 'send', text: 'Redis', session: 'b2c3d4e5', asked: 'Redis or Memcached?', fp: drawn.fp }
    assert.equal((await board.call('POST', '/api/act', { body: reply })).status, 202)
    await held.started()
    assert.equal((await board.call('GET', '/api/ping')).json().sending, 1)
    held.update()
    const served = await held.serve()
    const out = served.stdout
    // The page that is sending is the only address shown, with the note above it, and no second
    // page took its place in the address file.
    const { link: kept } = readPrintedLink(served, { wordings: [EN.serveAt] })
    assert.equal(new URL(kept).origin, board.url.origin, out)
    assert.ok(out.includes('A reply may still be on its way to an agent, so the board server that is already running is kept'), out)
    assert.equal(JSON.parse(readFileSync(board.served, 'utf8')).url, board.url.href)
    // Another reply to that session meets the one in flight; only one run of the agent started.
    const second = await board.call('POST', '/api/act', { body: { ...reply, text: 'Memcached' } })
    assert.equal(second.status, 409)
    assert.equal(held.ran().length, 1)
    // The address file 0.19.0 left beside progress.md is kept the same way while its page sends.
    const beside = join(board.dir, 'progress-serve.json')
    renameSync(board.served, beside)
    const oldRun = await held.serve()
    const old = oldRun.stdout
    const { link: oldLink } = readPrintedLink(oldRun, { wordings: [EN.serveAt] })
    assert.equal(new URL(oldLink).origin, board.url.origin, old)
    assert.ok(existsSync(beside) && !existsSync(board.served))
    renameSync(beside, board.served)
    // Once the reply is in, the page agrees to close and the newer copy starts its own.
    await held.release()
    const nextRun = await held.serve()
    const next = nextRun.stdout
    const { link: nextOpen } = readPrintedLink(nextRun, { wordings: [EN.serveAt] })
    const url = JSON.parse(readFileSync(board.served, 'utf8')).url
    assert.equal(new URL(nextOpen).origin, new URL(url).origin, next)
    urls.push(url)
    assert.notEqual(url, board.url.href)
    assert.ok(!next.includes('already running is kept'), next)
    assert.equal(JSON.parse(readFileSync(board.served, 'utf8')).url, url)
    // The page it replaced was started with no switch, as every page before #318 was: the new page has Send to Codex on.
    const address = new URL(url)
    assert.equal((await fetchAt('127.0.0.1', Number(address.port), 'GET', '/api/ping', { 'x-board-token': address.searchParams.get('t') })).json().codexSend, true)
    await held.exited()
  } finally {
    for (const url of urls) await closeAt(url, board.served)
    await held.stop()
  }
})

test('an address file naming a dead process, or a running one with nothing at its port, does not keep the next --serve from starting a page', { timeout: 60_000 }, async () => {
  // deadPid is a number no process has. The test's own is one that runs, as a number a restarted
  // computer gave to another program does.
  for (const pid of [deadPid, process.pid]) {
    const board = serveIn()
    const port = await freePort()
    const stale = `http://127.0.0.1:${port}/?t=gone`
    addressFixture(board.served, JSON.stringify({ pid, port, url: stale, path: board.path, built: '' }))
    const urls = []
    try {
      const out = await board.serve()
      urls.push(board.urlOf(out))
      assert.ok(urls[0], out)
      assert.notEqual(urls[0], stale)
      assert.ok(!out.includes('already running is kept'), out)
      assert.equal(JSON.parse(readFileSync(board.served, 'utf8')).url, urls[0])
    } finally {
      await board.end(urls)
    }
  }
})

test('a page whose process runs and whose port takes the connection but says nothing is shown with the note, and no second page starts', { timeout: 60_000 }, async () => {
  const board = serveIn()
  const sockets = new Set()
  const quiet = createNetServer(socket => {
    sockets.add(socket)
    socket.on('error', () => undefined)
  })
  await new Promise(done => quiet.listen(0, '127.0.0.1', done))
  const { port } = quiet.address()
  const stale = `http://127.0.0.1:${port}/?t=quiet`
  addressFixture(board.served, JSON.stringify({ pid: process.pid, port, url: stale, path: board.path, built: '' }))
  try {
    const { status, out } = await board.serveFailing()
    assert.equal(status, 1, out)
    assert.equal(board.urlOf(out), null, out)
    assert.equal(board.openUrlOf(out), null, out)
    assert.doesNotMatch(out, /\?t=/)
    assert.ok(!out.includes(stale), out)
    assert.ok(!out.includes(EN.serveKept), out)
    assert.ok(!out.includes('already open'), out)
    // It never answers for a one-use link, so the command says the board is busy, as for any
    // link request that fails.
    assert.equal(out.trim().split(/\r?\n/).at(-1), EN.serveBusy, out)
    assert.equal(JSON.parse(readFileSync(board.served, 'utf8')).url, stale)
  } finally {
    for (const socket of sockets) socket.destroy()
    quiet.close()
    rmSync(board.served, { force: true })
    await board.end([])
  }
})

// A request to the page at any of its addresses, the way a phone on the network sends one.
const fetchAt = (host, port, method, target, headers = {}, body) =>
  new Promise((done, fail) => {
    const sent = { host: `${host}:${port}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers }
    const req = request({ host, port, method, path: target, headers: sent }, res => {
      let data = ''
      res.setEncoding('utf8')
      res.on('data', chunk => (data += chunk))
      res.on('end', () => done({ status: res.statusCode, body: data, json: () => JSON.parse(data) }))
    })
    req.on('error', fail)
    req.end(body === undefined ? undefined : JSON.stringify(body))
  })

test('with --lan the page also opens on the local network, with a token of its own, where a phone can tick but not send to an agent', { timeout: 30_000 }, async t => {
  const board = await page()
  try {
    const { call, port, token, keyOf, rowOf } = board
    // Only the board script on the computer opens it: a script on a web page sends an Origin.
    assert.equal((await call('POST', '/api/lan', { body: {}, headers: { origin: `http://127.0.0.1:${port}` } })).status, 403)
    // An address that is not one of the computer's own is named as such.
    const wrong = await call('POST', '/api/lan', { body: { address: '8.8.8.8' } })
    assert.equal(wrong.status, 409)
    assert.equal(wrong.json().note, "8.8.8.8 is not a private network address of this computer, so the board can't open there.")
    const opened = await call('POST', '/api/lan', { body: {} })
    if (opened.status === 409) {
      t.skip(`no local network address here: ${opened.json().note}`)
      return
    }
    assert.equal(opened.status, 200, opened.body)
    const lan = new URL(opened.json().url)
    const phone = lan.searchParams.get('t')
    const host = lan.hostname
    const lanPort = Number(lan.port)
    assert.notEqual(phone, token)
    // Asked again while it is open, it gives the same address.
    assert.equal((await call('POST', '/api/lan', { body: {} })).json().url, lan.href)
    assert.equal((await fetchAt(host, lanPort, 'GET', `/?t=${phone}`)).status, 200)
    // The computer's token and names are not taken there, nor the phone's token on the computer.
    assert.equal((await fetchAt(host, lanPort, 'GET', `/?t=${token}`)).status, 403)
    assert.equal((await fetchAt(host, lanPort, 'GET', '/api/board', { host: `127.0.0.1:${lanPort}`, 'x-board-token': phone })).status, 421)
    assert.equal((await call('GET', '/api/board', { headers: { 'x-board-token': phone } })).status, 403)
    // From the network it cannot be opened again, and a reply to an agent is refused.
    assert.equal((await fetchAt(host, lanPort, 'POST', '/api/lan', { 'x-board-token': phone }, {})).status, 403)
    // Nor does it say where progress.md is, which names the person's account.
    assert.equal((await fetchAt(host, lanPort, 'GET', '/api/ping', { 'x-board-token': phone })).status, 404)
    assert.equal((await call('GET', '/api/ping')).status, 200)
    const seen = (await fetchAt(host, lanPort, 'GET', '/api/board', { 'x-board-token': phone })).json()
    assert.equal(seen.model.stopped.find(row => row.title === 'Pick the cache')?.send, 'open')
    const key = await keyOf('Pick the cache')
    const sent = await fetchAt(host, lanPort, 'POST', '/api/act', { 'x-board-token': phone }, { key, type: 'send', text: 'Redis', session: 'b2c3d4e5' })
    assert.equal(sent.status, 409)
    assert.equal(sent.json().note, "A reply to Grok Build runs a program on the computer, so it is sent from the computer's own page. You can copy the answer here.")
    assert.ok(!existsSync(join(board.dir, 'grok-ran.json')))
    // A tick from the phone is written the way the computer's page writes one.
    const fabrikam = await rowOf('Fabrikam fellowship')
    const ticked = await fetchAt(host, lanPort, 'POST', '/api/act', { 'x-board-token': phone }, { key: fabrikam.key, type: 'tick', text: 'Ask two referees', fp: fabrikam.fp })
    assert.equal(ticked.status, 200, ticked.body)
    assert.ok(readFileSync(board.path, 'utf8').includes('- [x] Ask two referees'))
  } finally {
    await board.close()
  }
})

test("--serve --lan prints the page's network address, a QR code of it and that the link is unencrypted, and a second run gives the same address", { timeout: 60_000 }, async t => {
  const board = serveIn()
  const urls = []
  const serveLan = () =>
    new Promise((done, fail) => execFile(process.execPath, [board.script, '--serve', '--no-open', '--lan'], { env: board.env, encoding: 'utf8', timeout: 20_000 }, (error, stdout, stderr) => (error ? fail(error) : done({ stdout, stderr }))))
  try {
    // The address line, then the phone's block: its address, its QR code and the warning (#1970).
    const read = { wordings: [EN.serveAt], lan: { at: [EN.serveLanAt], warn: [EN.serveLanWarn], none: [EN.serveLanNone, EN.serveLanFailed] } }
    const ran = await serveLan()
    const out = ran.stdout
    urls.push(board.urlOf(ran, read))
    assert.ok(urls[0], out)
    const { lan } = readPrintedLink(ran, read)
    if (lan === null) {
      assert.ok(out.includes('This computer has no address on a local network'), out)
      t.skip('no local network address here')
      return
    }
    // NO_COLOR: the light modules are the ink, so the code's quiet zone prints as solid lines.
    assert.match(out, /scan this code:\n█{29,}\n█{29,}\n/)
    // The link is plain HTTP on a shared network, and the output says so (#1146).
    assert.ok(out.includes(EN.serveLanWarn), out)
    assert.ok(!out.includes('\u001b['))
    const again = await serveLan()
    assert.equal(board.urlOf(again, read), urls[0], again.stdout)
    assert.equal(readPrintedLink(again, read).lan, lan, again.stdout)
  } finally {
    await board.end(urls)
  }
})


const TIDY_NOW = Date.UTC(2026, 9, 17, 12)
const tidyFixture = fn => {
  const dir = mkdtempSync(join(tmpdir(), 'board-tidy-'))
  try {
    const path = join(dir, 'progress.md')
    const script = join(dir, 'agent-board.mjs')
    writeFileSync(script, `globalThis.AGENT_BOARD = ${JSON.stringify({ path, lang: 'en' })}\nDate.now = () => ${TIDY_NOW}\n${BOARD_SCRIPT}`)
    const command = (args = ['--tidy'], preload = '') => spawnSync(process.execPath, [...(preload ? ['-r', preload] : []), script, ...args], {
      cwd: dir, encoding: 'utf8', timeout: 10000,
      env: { ...process.env, HOME: dir, USERPROFILE: dir, CLAUDE_CONFIG_DIR: dir, CLAUDE_PROGRESS_FILE: path, NO_COLOR: '1' },
    })
    const snapshot = () => Object.fromEntries(readdirSync(dir).map(name => [name, readFileSync(join(dir, name))]))
    const block = (session, title, state, hours, step = '- [x] Finished') => `<!-- auto session=${session} agent=codex state=${state}${hours === null ? '' : ` updated=${new Date(TIDY_NOW - hours * 3600000).toISOString()}`} -->\n### ${title}\n${step}\n<!-- /auto session=${session} -->\n`
    fn({ dir, path, command, snapshot, block })
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }) }
}

test('--tidy archives done blocks older than 12 hours and stopped ones older than 3 days', () => {
  for (const lang of ['en', 'zh-TW', 'zh-CN']) tidyFixture(f => {
    const removed = [
      f.block('a1b2c301', 'Old done', 'done', 13),
      f.block('a1b2c302', 'Old ended', 'ended', 73, '- [ ] Unfinished'),
      f.block('a1b2c303', 'Old silent', 'working', 73, '- [~] Paused'),
    ]
    const kept = [
      f.block('a1b2c304', 'Fresh done', 'done', 11),
      f.block('a1b2c305', 'Fresh stopped', 'ended', 71, '- [ ] Unfinished'),
      f.block('a1b2c306', 'Active', 'working', 1, '- [~] Working'),
      f.block('a1b2c307', 'Unanswered', 'ended', 100, '- [?] Publish, OK?'),
      f.block('a1b2c308', 'Unknown clock', 'done', null),
      f.block('a1b2c309', 'Future clock', 'done', -24),
      f.block('a1b2c310', 'Incomplete block', 'done', 100).replace('<!-- /auto session=a1b2c310 -->\n', ''),
    ]
    writeFileSync(f.path, `## Synthetic\n${removed.join('\n')}\n${kept.join('\n')}`)
    const help = f.command(['--help', '--lang', lang])
    assert.equal(help.status, 0, help.stderr)
    assert.ok(help.stdout.includes('--tidy'), help.stdout)
    const result = f.command(['--tidy', '--lang', lang])
    assert.equal(result.status, 0, result.stderr)
    const after = readFileSync(f.path, 'utf8')
    for (const text of kept) assert.ok(after.includes(text), text)
    const archive = readdirSync(f.dir).filter(name => name.startsWith('progress-archive-'))
    assert.equal(archive.length, 1)
    const history = readFileSync(join(f.dir, archive[0]), 'utf8')
    for (const title of ['Old done', 'Old ended', 'Old silent']) {
      assert.ok(!after.includes(title), after)
      assert.equal(history.split(`### ${title}`).length - 1, 1, history)
    }
    assert.ok(history.includes('- [ ] Unfinished') && history.includes('- [~] Paused'), history)
    const beforeRetry = f.snapshot()
    assert.equal(f.command().status, 0)
    assert.deepEqual(f.snapshot(), beforeRetry)
  })
})

test('--tidy counts two done blocks that share a title and steps as two archived tasks', () => {
  tidyFixture(f => {
    writeFileSync(f.path, `## Synthetic\n${f.block('a1b2c311', 'Local synthetic task', 'done', 13)}\n${f.block('a1b2c312', 'Local synthetic task', 'done', 13)}`)
    const result = f.command(['--tidy', '--lang', 'en'])
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout, 'Archived 2 tasks.\n')
    assert.ok(!readFileSync(f.path, 'utf8').includes('Local synthetic task'))
    const archive = readdirSync(f.dir).filter(name => name.startsWith('progress-archive-'))
    const history = readFileSync(join(f.dir, archive[0]), 'utf8')
    assert.equal(history.split('### Local synthetic task').length - 1, 2, history)
  })
})

test('--tidy adds both of two same-title done blocks to an archive that already holds one like them, and a retry after a save that removed nothing adds none', () => {
  tidyFixture(f => {
    const copies = () => readdirSync(f.dir).filter(name => name.startsWith('progress-archive-')).map(name => readFileSync(join(f.dir, name), 'utf8')).join('').split('### Local synthetic task').length - 1
    writeFileSync(f.path, `## Synthetic\n${f.block('a1b2c313', 'Local synthetic task', 'done', 13)}`)
    assert.equal(f.command(['--tidy', '--lang', 'en']).stdout, 'Archived 1 task.\n')
    const two = `## Synthetic\n${f.block('a1b2c314', 'Local synthetic task', 'done', 13)}\n${f.block('a1b2c315', 'Local synthetic task', 'done', 13)}`
    writeFileSync(f.path, two)
    const result = f.command(['--tidy', '--lang', 'en'])
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout, 'Archived 2 tasks.\n')
    assert.ok(!readFileSync(f.path, 'utf8').includes('Local synthetic task'))
    assert.equal(copies(), 3)
    // The two were saved to the archive but are back in the file, as after a process that stopped
    // before it removed them: they leave, and the archive keeps one copy of each.
    writeFileSync(f.path, two)
    const archiveFile = readdirSync(f.dir).find(name => name.startsWith('progress-archive-'))
    const archiveContent = readFileSync(join(f.dir, archiveFile), 'utf8')
    const savedEntries = archiveContent.split('\n\n').filter(part => part.includes('### Local synthetic task')).slice(-2)
    const boardHash = createHash('sha256').update(two).digest('hex')
    writeFileSync(join(f.dir, 'progress-archive.pending'), JSON.stringify({ version: 1, boardHash, entries: savedEntries.map(entry => ({ entry, held: 1, boardHash })) }) + '\n')
    assert.equal(f.command(['--tidy', '--lang', 'en']).status, 0)
    assert.ok(!readFileSync(f.path, 'utf8').includes('Local synthetic task'))
    assert.equal(copies(), 3)
  })
})

test('--tidy twice on the same day with one same-title same-steps done block each time: the archive ends with two entries', () => {
  tidyFixture(f => {
    const copies = () => readdirSync(f.dir).filter(name => name.startsWith('progress-archive-')).map(name => readFileSync(join(f.dir, name), 'utf8')).join('').split('### Local synthetic task').length - 1
    writeFileSync(f.path, `## Synthetic\n${f.block('a1b2c316', 'Local synthetic task', 'done', 13)}`)
    assert.equal(f.command(['--tidy', '--lang', 'en']).stdout, 'Archived 1 task.\n')
    assert.equal(copies(), 1)
    writeFileSync(f.path, `## Synthetic\n${f.block('a1b2c317', 'Local synthetic task', 'done', 13)}`)
    const result = f.command(['--tidy', '--lang', 'en'])
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout, 'Archived 1 task.\n')
    assert.ok(!readFileSync(f.path, 'utf8').includes('Local synthetic task'))
    assert.equal(copies(), 2)
  })
})

const bulkBlock = (session, agent, state, hours, step = '- [x] Finished') => `<!-- auto session=${session} agent=${agent} state=${state} updated=${ago(hours * 3600000)} -->\n### ${agent} ${state} ${session}\n${step}\n<!-- /auto session=${session} -->\n`

test('tidy --stopped moves every stopped block and names the count', { timeout: 30_000 }, async () => {
  const board = await page()
  try {
    writeFileSync(board.path, `# Progress\n\n## Synthetic\n${bulkBlock('b1c2d3e1', 'codex', 'ended', 73)}\n${bulkBlock('b1c2d3e2', 'grok', 'working', 73, '- [~] Paused')}\n${bulkBlock('b1c2d3e3', 'codex', 'working', 1, '- [ ] Next')}\n${bulkBlock('b1c2d3e4', 'codex', 'done', 11)}`)
    const preview = await board.call('POST', '/api/tidy-bulk', { body: { kind: 'preview', selector: { kind: 'stopped' } } })
    assert.equal(preview.status, 200, preview.body)
    assert.equal(preview.json().note, 'Preview: 3 blocks would be archived.')
    assert.equal(preview.json().count, 3)
    const confirmed = await board.call('POST', '/api/tidy-bulk', { body: { kind: 'confirm', token: preview.json().token, preview: preview.json().preview } })
    assert.equal(confirmed.status, 200, confirmed.body)
    assert.equal(confirmed.json().note, 'Archived 3 blocks.')
    const after = readFileSync(board.path, 'utf8')
    assert.ok(!after.includes('b1c2d3e1') && !after.includes('b1c2d3e2') && !after.includes('b1c2d3e4'), after)
    assert.ok(after.includes('b1c2d3e3'), after)
    const archive = readdirSync(board.dir).filter(name => name.startsWith('progress-archive-'))
    assert.equal(archive.length, 1)
    const history = readFileSync(join(board.dir, archive[0]), 'utf8')
    assert.ok(history.includes('b1c2d3e1') && history.includes('b1c2d3e2') && history.includes('b1c2d3e4'), history)
  } finally { await board.close() }
})

test('tidy --agent grok leaves other agents\' blocks alone', { timeout: 30_000 }, async () => {
  const board = await page()
  try {
    writeFileSync(board.path, `# Progress\n\n## Synthetic\n${bulkBlock('b1c2d3f1', 'codex', 'ended', 73)}\n${bulkBlock('b1c2d3f2', 'grok', 'ended', 73)}\n${bulkBlock('b1c2d3f3', 'muse', 'ended', 73)}`)
    const preview = await board.call('POST', '/api/tidy-bulk', { body: { kind: 'preview', selector: { kind: 'agent', value: 'grok' } } })
    assert.equal(preview.status, 200, preview.body)
    assert.equal(preview.json().count, 1)
    const confirmed = await board.call('POST', '/api/tidy-bulk', { body: { kind: 'confirm', token: preview.json().token, preview: preview.json().preview } })
    assert.equal(confirmed.status, 200, confirmed.body)
    assert.equal(confirmed.json().note, 'Archived 1 block.')
    const after = readFileSync(board.path, 'utf8')
    assert.ok(after.includes('b1c2d3f1') && after.includes('b1c2d3f3') && !after.includes('b1c2d3f2'), after)
  } finally { await board.close() }
})

test('tidy --older 14 refuses a row that changed during the sweep', { timeout: 30_000 }, async () => {
  const board = await page()
  try {
    const first = bulkBlock('b1c2d401', 'codex', 'ended', 24 * 20)
    const second = bulkBlock('b1c2d402', 'codex', 'ended', 24 * 20)
    writeFileSync(board.path, `# Progress\n\n## Synthetic\n${first}\n${second}\n${bulkBlock('b1c2d403', 'codex', 'ended', 24 * 5)}`)
    const preview = await board.call('POST', '/api/tidy-bulk', { body: { kind: 'preview', selector: { kind: 'older', days: 14 } } })
    assert.equal(preview.status, 200, preview.body)
    assert.equal(preview.json().count, 2)
    // The row changes between the preview and the confirm: a step is reworded.
    writeFileSync(board.path, readFileSync(board.path, 'utf8').replace('- [x] Finished', '- [x] Finished later'))
    const confirmed = await board.call('POST', '/api/tidy-bulk', { body: { kind: 'confirm', token: preview.json().token, preview: preview.json().preview } })
    assert.equal(confirmed.status, 200, confirmed.body)
    assert.equal(confirmed.json().note, 'Archived 1 block; 1 refused because its state changed.')
    const after = readFileSync(board.path, 'utf8')
    assert.ok(after.includes('Finished later') && after.includes('b1c2d403'), after)
    assert.ok(!after.includes('b1c2d402'), after)
    const journals = readdirSync(board.dir).filter(name => name.startsWith('progress-journal-'))
    assert.equal(journals.length, 1)
    const journal = readFileSync(join(board.dir, journals[0]), 'utf8')
    assert.equal(journal.split('"state":"prepared"').length - 1, 1, journal)
    assert.equal(journal.split('"state":"committed"').length - 1, 1, journal)
    assert.ok(journal.includes('b1c2d402') && !journal.includes('b1c2d401'), journal)
  } finally { await board.close() }
})

test('tidy --stopped refuses a block changed while its prepared marker lands', { timeout: 30_000 }, () => {
  tidyFixture(f => {
    writeFileSync(f.path, `## Synthetic\n${f.block('a1b2c341', 'Old ended', 'ended', 73)}\n`)
    // A second writer lands a question in the block while the prepared marker
    // is written: the archive callback must recheck the fingerprint and refuse.
    const preload = join(f.dir, 'race-preload.cjs')
    writeFileSync(preload, `
const fs = require('node:fs')
const write = fs.writeFileSync
let fired = false
fs.writeFileSync = function (file, data, ...rest) {
  const text = typeof data === 'string' ? data : (Buffer.isBuffer(data) ? data.toString('utf8') : '')
  if (!fired && typeof file === 'string' && text.includes('"state":"prepared"')) {
    fired = true
    const progress = process.env.CLAUDE_PROGRESS_FILE
    const body = fs.readFileSync(progress, 'utf8')
    write.call(this, progress, body.replace('### Old ended\\n', '### Old ended\\n- [?] Added while prepared, OK?\\n'))
  }
  return write.call(this, file, data, ...rest)
}
`)
    const twice = f.command(['--keys', 'A A'], preload)
    assert.equal(twice.status, 0, twice.stderr)
    assert.match(twice.stdout, /Archived 0 blocks; 1 refused because its state changed\./)
    const after = readFileSync(f.path, 'utf8')
    assert.ok(after.includes('a1b2c341') && after.includes('Added while prepared, OK?'), after)
    assert.deepEqual(readdirSync(f.dir).filter(name => name.startsWith('progress-archive-')), [])
    const journals = readdirSync(f.dir).filter(name => name.startsWith('progress-journal-'))
    assert.equal(journals.length, 1)
    const journal = readFileSync(join(f.dir, journals[0]), 'utf8')
    assert.equal(journal.split('"state":"prepared"').length - 1, 1, journal)
    assert.equal(journal.split('"state":"committed"').length - 1, 0, journal)
  })
})

test('tidy --stopped with a long configured stale timeout keeps a 13-hour working block', { timeout: 30_000 }, () => {
  tidyFixture(f => {
    writeFileSync(f.path, `## Synthetic\n${f.block('a1b2c351', 'Still working', 'working', 13, '- [~] Working')}\n`)
    const plain = f.command(['--tidy', '--stopped'])
    assert.equal(plain.status, 0, plain.stderr)
    assert.equal(plain.stdout, 'Preview: 1 block would be archived.\nA terminal confirmation is needed. Preview and type ARCHIVE in a terminal, or use the board page.\n')
    const configured = f.command(['--tidy', '--stopped', '--stale-ms', '172800000'])
    assert.equal(configured.status, 0, configured.stderr)
    assert.equal(configured.stdout, 'Preview: 0 blocks would be archived.\nA terminal confirmation is needed. Preview and type ARCHIVE in a terminal, or use the board page.\n')
    const twice = f.command(['--keys', 'A A', '--stale-ms', '172800000'])
    assert.equal(twice.status, 0, twice.stderr)
    const after = readFileSync(f.path, 'utf8')
    assert.ok(after.includes('a1b2c351'), after)
    assert.deepEqual(readdirSync(f.dir).filter(name => name.startsWith('progress-archive-')), [])
  })
})

test('tidy --stopped refuses a block that asks when its question has no kept record, and journals the block it moves', { timeout: 30_000 }, async () => {
  const board = await page()
  try {
    writeFileSync(board.path, `# Progress\n\n## Synthetic\n${bulkBlock('b1c2d411', 'codex', 'ended', 73, '- [?] Publish, OK?')}\n${bulkBlock('b1c2d412', 'codex', 'ended', 73)}`)
    const preview = await board.call('POST', '/api/tidy-bulk', { body: { kind: 'preview', selector: { kind: 'stopped' } } })
    assert.equal(preview.json().count, 2)
    const confirmed = await board.call('POST', '/api/tidy-bulk', { body: { kind: 'confirm', token: preview.json().token, preview: preview.json().preview } })
    assert.equal(confirmed.status, 200, confirmed.body)
    assert.equal(confirmed.json().note, 'Archived 1 block; 1 refused because its state changed.')
    const after = readFileSync(board.path, 'utf8')
    assert.ok(after.includes('Publish, OK?') && !after.includes('b1c2d412'), after)
  } finally { await board.close() }
})

test('the page shows the bulk archive section, and cancelling a preview discards its token', { timeout: 30_000 }, async () => {
  const board = await page()
  try {
    writeFileSync(board.path, `# Progress\n\n## Synthetic\n${bulkBlock('b1c2d421', 'codex', 'ended', 73)}`)
    const html = (await board.call('GET', `/?t=${board.token}`)).body
    assert.ok(html.includes('id="tidy-bulk"'), html)
    assert.ok(html.includes('Bulk archive') && html.includes('Stopped sessions') && html.includes('One agent') && html.includes('Older than'), html)
    const preview = await board.call('POST', '/api/tidy-bulk', { body: { kind: 'preview', selector: { kind: 'stopped' } } })
    assert.equal(preview.json().count, 1)
    const cancelled = await board.call('POST', '/api/tidy-bulk', { body: { kind: 'cancel', token: preview.json().token } })
    assert.equal(cancelled.status, 200, cancelled.body)
    assert.equal(cancelled.json().note, 'Cancelled. Nothing was archived.')
    const confirmed = await board.call('POST', '/api/tidy-bulk', { body: { kind: 'confirm', token: preview.json().token, preview: preview.json().preview } })
    assert.equal(confirmed.status, 409, confirmed.body)
    assert.equal(confirmed.json().note, 'The preview expired. Preview again.')
    assert.ok(readFileSync(board.path, 'utf8').includes('b1c2d421'))
  } finally { await board.close() }
})

test('--tidy --stopped without a terminal only previews, and conflicting or invalid selectors change nothing', () => {
  tidyFixture(f => {
    const file = `## Synthetic\n${f.block('a1b2c321', 'Old ended', 'ended', 73)}\n${f.block('a1b2c322', 'Active', 'working', 1, '- [~] Working')}`
    writeFileSync(f.path, file)
    const preview = f.command(['--tidy', '--stopped'])
    assert.equal(preview.status, 0, preview.stderr)
    assert.equal(preview.stdout, 'Preview: 1 block would be archived.\nA terminal confirmation is needed. Preview and type ARCHIVE in a terminal, or use the board page.\n')
    assert.equal(readFileSync(f.path, 'utf8'), file)
    assert.deepEqual(readdirSync(f.dir).filter(name => name.startsWith('progress-archive-')), [])
    const conflict = f.command(['--tidy', '--stopped', '--agent', 'grok'])
    assert.equal(conflict.status, 1)
    assert.equal(conflict.stdout, 'Choose a valid scope.\n')
    assert.equal(readFileSync(f.path, 'utf8'), file)
    const invalid = f.command(['--tidy', '--agent', 'GROK!'])
    assert.equal(invalid.status, 1)
    assert.equal(invalid.stdout, 'Choose a valid scope.\n')
    assert.equal(readFileSync(f.path, 'utf8'), file)
  })
})

// Each press starts a cold Node, and a cold start is slow under load. The test
// checks what the presses do, not how fast a cold start is, so the presses
// carry no timeout of their own; the test timeout is the only bound, as in
// the other terminal-board tests. The presses also clear CLAUDE_PROGRESS_FILE,
// as the other board spawns do: a value inherited from the runner would
// redirect the board away from this fixture's file.
test('terminal A previews stopped blocks on the first press and archives them on the second', { timeout: 30_000 }, () => {
  tidyFixture(f => {
    writeFileSync(f.path, `## Synthetic\n${f.block('a1b2c331', 'Old ended', 'ended', 73)}\n${f.block('a1b2c332', 'Active', 'working', 1, '- [~] Working')}`)
    const once = execFileSync(process.execPath, [join(f.dir, 'agent-board.mjs'), '--keys', 'A'], { env: { ...process.env, CLAUDE_PROGRESS_FILE: '', NO_COLOR: '1' }, encoding: 'utf8' })
    assert.match(once, /Preview: 1 block would be archived\./)
    assert.match(once, /Press A again to confirm the archive/)
    assert.ok(readFileSync(f.path, 'utf8').includes('Old ended'))
    const twice = execFileSync(process.execPath, [join(f.dir, 'agent-board.mjs'), '--keys', 'A A'], { env: { ...process.env, CLAUDE_PROGRESS_FILE: '', NO_COLOR: '1' }, encoding: 'utf8' })
    assert.match(twice, /Archived 1 block\./)
    const after = readFileSync(f.path, 'utf8')
    assert.ok(!after.includes('Old ended') && after.includes('Active'), after)
  })
})

test('--tidy with archive saved and task not removed (simulated failure), then tidy again: one entry, not two', () => {
  tidyFixture(f => {
    const copies = () => readdirSync(f.dir).filter(name => name.startsWith('progress-archive-')).map(name => readFileSync(join(f.dir, name), 'utf8')).join('').split('### Local synthetic task').length - 1
    const one = `## Synthetic\n${f.block('a1b2c318', 'Local synthetic task', 'done', 13)}`
    const pending = join(f.dir, 'progress-archive.pending')
    writeFileSync(f.path, one)
    assert.equal(f.command(['--tidy', '--lang', 'en']).stdout, 'Archived 1 task.\n')
    assert.equal(copies(), 1)
    writeFileSync(f.path, one)
    const archiveFile = readdirSync(f.dir).find(name => name.startsWith('progress-archive-'))
    const archiveContent = readFileSync(join(f.dir, archiveFile), 'utf8')
    const savedEntry = archiveContent.split('\n\n').find(part => part.includes('### Local synthetic task'))
    const boardHash = createHash('sha256').update(one).digest('hex')
    writeFileSync(pending, JSON.stringify({ version: 1, boardHash, entries: [{ entry: savedEntry, held: 0, boardHash }] }) + '\n')
    const result = f.command(['--tidy', '--lang', 'en'])
    assert.equal(result.status, 0, result.stderr)
    assert.ok(!readFileSync(f.path, 'utf8').includes('Local synthetic task'))
    assert.equal(copies(), 1)
    assert.ok(!existsSync(pending))
  })
})

test('--tidy with archive holding X once, board holding new identical X, and note left over from failed removal: archive ends with two entries', () => {
  tidyFixture(f => {
    const copies = () => readdirSync(f.dir).filter(name => name.startsWith('progress-archive-')).map(name => readFileSync(join(f.dir, name), 'utf8')).join('').split('### Local synthetic task').length - 1
    const one = `## Synthetic\n${f.block('a1b2c319', 'Local synthetic task', 'done', 13)}`
    const pending = join(f.dir, 'progress-archive.pending')
    const failUnlink = join(f.dir, 'fail-unlink.cjs')
    writeFileSync(failUnlink, `
const fs = require('fs')
const orig = fs.unlinkSync
fs.unlinkSync = function(file, ...args) {
  if (typeof file === 'string' && file.includes('progress-archive.pending')) {
    const err = new Error('EBUSY: resource busy or locked, unlink ' + JSON.stringify(file))
    err.code = 'EBUSY'
    throw err
  }
  return orig.call(this, file, ...args)
}
`)
    writeFileSync(f.path, one)
    const first = f.command(['--tidy', '--lang', 'en'], failUnlink)
    assert.equal(first.status, 0)
    assert.ok(first.stderr.includes('Could not remove pending note progress-archive.pending (EBUSY).'), first.stderr)
    assert.ok(!first.stderr.includes(f.dir), first.stderr)
    assert.equal(copies(), 1)
    assert.ok(existsSync(pending))
    assert.ok(readFileSync(pending, 'utf8').includes('boardHash'))

    writeFileSync(f.path, `## Synthetic\n${f.block('a1b2c320', 'Local synthetic task', 'done', 13)}`)
    const result = f.command(['--tidy', '--lang', 'en'])
    assert.equal(result.status, 0, result.stderr)
    assert.ok(!readFileSync(f.path, 'utf8').includes('Local synthetic task'))
    assert.equal(copies(), 2)
    assert.ok(!existsSync(pending))
  })
})

test('--tidy does not restamp a leftover pending record onto a later twin when another task fails to clear', () => {
  tidyFixture(f => {
    const copies = task => readdirSync(f.dir).filter(name => name.startsWith('progress-archive-')).map(name => readFileSync(join(f.dir, name), 'utf8')).join('').split(task).length - 1
    const pending = join(f.dir, 'progress-archive.pending')
    const t1 = Date.UTC(2026, 9, 17, 20)
    const t2 = Date.UTC(2026, 9, 17, 23)
    const blockAt = (session, title, updatedMs) =>
      `<!-- auto session=${session} agent=codex state=done updated=${new Date(updatedMs).toISOString()} -->\n### ${title}\n- [x] Finished\n<!-- /auto session=${session} -->\n`
    const runAt = (ms, extraPreload = '') => {
      const preload = join(f.dir, `clock-${ms}.cjs`)
      writeFileSync(preload, `Object.defineProperty(Date, 'now', { get: () => () => ${ms}, set: () => {} });\n${extraPreload}`)
      return f.command(['--tidy', '--lang', 'en'], preload)
    }

    writeFileSync(f.path, `## Synthetic\n${blockAt('a1b2c340', 'Twin X', t1 - 13 * 3600000)}`)
    const first = runAt(t1, `
const fs = require('fs')
const origUnlink = fs.unlinkSync
fs.unlinkSync = function(file, ...args) {
  if (typeof file === 'string' && file.includes('progress-archive.pending')) {
    const err = new Error('EBUSY')
    err.code = 'EBUSY'
    throw err
  }
  return origUnlink.call(this, file, ...args)
}
`)
    assert.equal(first.status, 0)
    assert.equal(copies('### Twin X'), 1)
    assert.ok(existsSync(pending))

    const secondBoard = `## Synthetic\n${blockAt('a1b2c341', 'Task Y', t1 - 13 * 3600000)}\n${blockAt('a1b2c342', 'Twin X', t1 - 10 * 3600000)}`
    writeFileSync(f.path, secondBoard)
    const second = runAt(t1, `
const fs = require('fs')
const origRename = fs.renameSync
fs.renameSync = function(from, to, ...args) {
  if (typeof to === 'string' && to.includes('progress.md')) {
    throw new Error('SIMULATED_BOARD_RENAME_FAILURE')
  }
  return origRename.call(this, from, to, ...args)
}
`)
    assert.notEqual(second.status, 0)
    assert.equal(readFileSync(f.path, 'utf8'), secondBoard)
    assert.equal(copies('### Task Y'), 1)
    assert.equal(copies('### Twin X'), 1)

    const third = runAt(t2)
    assert.equal(third.status, 0, third.stderr)
    assert.equal(third.stdout, 'Archived 2 tasks.\n')
    assert.equal(copies('### Task Y'), 1)
    assert.equal(copies('### Twin X'), 2)
    assert.ok(!existsSync(pending))
  })
})

test('--tidy removing nothing preserves an interrupted manual archive note', () => {
  tidyFixture(f => {
    const copies = () => readdirSync(f.dir).filter(name => name.startsWith('progress-archive-')).map(name => readFileSync(join(f.dir, name), 'utf8')).join('').split('### Manual unfinished').length - 1
    const pending = join(f.dir, 'progress-archive.pending')
    writeFileSync(f.path, '## Synthetic\n### Manual unfinished\n- [ ] Still open\n')
    const failBoard = join(f.dir, 'fail-manual-board.cjs')
    writeFileSync(failBoard, `
const fs = require('fs')
const orig = fs.renameSync
fs.renameSync = function(from, to, ...args) {
  if (typeof to === 'string' && to.includes('progress.md')) {
    throw new Error('SIMULATED_BOARD_RENAME_FAILURE')
  }
  return orig.call(this, from, to, ...args)
}
`)
    const crashed = f.command(['--keys', 'a', '--lang', 'en'], failBoard)
    assert.notEqual(crashed.status, 0)
    assert.equal(copies(), 1)
    assert.ok(existsSync(pending))

    const noopTidy = f.command(['--tidy', '--lang', 'en'])
    assert.equal(noopTidy.status, 0, noopTidy.stderr)
    assert.ok(existsSync(pending))

    const retried = f.command(['--keys', 'a', '--lang', 'en'])
    assert.equal(retried.status, 0, retried.stderr)
    assert.equal(copies(), 1)
    assert.ok(!readFileSync(f.path, 'utf8').includes('Manual unfinished'))
    assert.ok(!existsSync(pending))
  })
})

test('--tidy keeps archive copy counts across multiple part rotations', () => {
  tidyFixture(f => {
    const copies = () => readdirSync(f.dir).filter(name => name.startsWith('progress-archive-') && name.endsWith('.md')).map(name => readFileSync(join(f.dir, name), 'utf8')).join('').split('### Local synthetic task').length - 1
    writeFileSync(f.path, `## Synthetic\n${f.block('a1b2c350', 'Local synthetic task', 'done', 13)}`)
    assert.equal(f.command(['--tidy', '--lang', 'en']).status, 0)
    const part1 = join(f.dir, 'progress-archive-2026-10.md')
    const part2 = join(f.dir, 'progress-archive-2026-10-2.md')
    const pad = `\n\n## Padding · 2026-10-01\n### Filler\n- [x] ${'p'.repeat(1_048_600)}\n`
    writeFileSync(part1, readFileSync(part1, 'utf8') + pad)
    writeFileSync(part2, `# Archive\n\n## Padding · 2026-10-02\n### Filler\n- [x] ${'q'.repeat(1_048_500)}\n`)

    writeFileSync(f.path, `## Synthetic\n${f.block('a1b2c351', 'Local synthetic task', 'done', 13)}`)
    const failBoard = join(f.dir, 'fail-rot-board.cjs')
    writeFileSync(failBoard, `
const fs = require('fs')
const orig = fs.renameSync
fs.renameSync = function(from, to, ...args) {
  if (typeof to === 'string' && to.includes('progress.md')) {
    throw new Error('SIMULATED_BOARD_RENAME_FAILURE')
  }
  return orig.call(this, from, to, ...args)
}
`)
    const crashed = f.command(['--tidy', '--lang', 'en'], failBoard)
    assert.notEqual(crashed.status, 0)
    assert.equal(copies(), 2)
    assert.ok(statSync(part2).size >= 1_048_576)

    const retry = f.command(['--tidy', '--lang', 'en'])
    assert.equal(retry.status, 0, retry.stderr)
    assert.equal(copies(), 2)
    assert.ok(!readFileSync(f.path, 'utf8').includes('Local synthetic task'))
  })
})

test('--tidy preserves recovery records when extending a pending archive with a new entry', () => {
  tidyFixture(f => {
    const copies = task => readdirSync(f.dir).filter(name => name.startsWith('progress-archive-')).map(name => readFileSync(join(f.dir, name), 'utf8')).join('').split(task).length - 1
    const taskX = '### Task X\n- [x] Finished'
    const entryX = `## Synthetic · 2026-10-16\n${taskX}`
    const blockX = f.block('a1b2c330', 'Task X', 'done', 13)
    const blockY = f.block('a1b2c331', 'Task Y', 'done', 13)
    const pending = join(f.dir, 'progress-archive.pending')
    const boardPath = f.path

    const archiveFile = join(f.dir, 'progress-archive-2026-10.md')
    writeFileSync(archiveFile, `# Archive\n\n${entryX}\n`)
    const initialBoard = `## Synthetic\n${blockX}\n${blockY}`
    const initialBoardHash = createHash('sha256').update(initialBoard).digest('hex')
    writeFileSync(boardPath, initialBoard)
    writeFileSync(pending, JSON.stringify({ version: 1, boardHash: initialBoardHash, entries: [{ entry: entryX, held: 0, boardHash: initialBoardHash }] }) + '\n')

    const failBoard = join(f.dir, 'fail-board.cjs')
    writeFileSync(failBoard, `
const fs = require('fs')
const orig = fs.renameSync
fs.renameSync = function(from, to, ...args) {
  if (typeof to === 'string' && to.includes('progress.md')) {
    throw new Error('SIMULATED_BOARD_RENAME_FAILURE')
  }
  return orig.call(this, from, to, ...args)
}
`)
    const crashed = f.command(['--tidy', '--lang', 'en'], failBoard)
    assert.notEqual(crashed.status, 0)
    assert.ok(readFileSync(boardPath, 'utf8').includes('Task X'))
    assert.ok(readFileSync(boardPath, 'utf8').includes('Task Y'))
    assert.equal(copies('### Task X'), 1)
    assert.equal(copies('### Task Y'), 1)
    assert.ok(existsSync(pending))
    const noteText = readFileSync(pending, 'utf8')
    assert.ok(noteText.includes('Task X'))
    assert.ok(noteText.includes('Task Y'))

    const retry = f.command(['--tidy', '--lang', 'en'])
    assert.equal(retry.status, 0, retry.stderr)
    assert.ok(!readFileSync(boardPath, 'utf8').includes('Task X'))
    assert.ok(!readFileSync(boardPath, 'utf8').includes('Task Y'))
    assert.equal(copies('### Task X'), 1)
    assert.equal(copies('### Task Y'), 1)
    assert.ok(!existsSync(pending))
  })
})

test('--tidy when archive write fails after note is written: task stays in progress.md, and next tidy archives it once', () => {
  tidyFixture(f => {
    const copies = () => readdirSync(f.dir).filter(name => name.startsWith('progress-archive-')).map(name => readFileSync(join(f.dir, name), 'utf8')).join('').split('### Local synthetic task').length - 1
    const earlier = `## Synthetic\n${f.block('a1b2c320', 'Local synthetic task', 'done', 13)}`
    writeFileSync(f.path, earlier)
    assert.equal(f.command(['--tidy', '--lang', 'en']).stdout, 'Archived 1 task.\n')
    assert.equal(copies(), 1)

    const one = `## Synthetic\n${f.block('a1b2c321', 'Local synthetic task', 'done', 13)}`
    const pending = join(f.dir, 'progress-archive.pending')
    const failArchive = join(f.dir, 'fail-archive.cjs')
    writeFileSync(failArchive, `
const fs = require('fs')
const orig = fs.writeFileSync
fs.writeFileSync = function(file, data, ...args) {
  if (typeof file === 'string' && file.includes('progress-archive-')) {
    throw new Error('SIMULATED_ARCHIVE_WRITE_FAILURE')
  }
  return orig.call(this, file, data, ...args)
}
`)
    writeFileSync(f.path, one)
    const crashed = f.command(['--tidy', '--lang', 'en'], failArchive)
    assert.notEqual(crashed.status, 0)
    assert.ok(readFileSync(f.path, 'utf8').includes('Local synthetic task'))
    assert.equal(copies(), 1)
    assert.ok(existsSync(pending))

    const retry = f.command(['--tidy', '--lang', 'en'])
    assert.equal(retry.status, 0, retry.stderr)
    assert.ok(!readFileSync(f.path, 'utf8').includes('Local synthetic task'))
    assert.equal(copies(), 2)
    assert.ok(!existsSync(pending))
  })
})

test('--tidy when note write fails: nothing is archived and board is unchanged', () => {
  tidyFixture(f => {
    const copies = () => readdirSync(f.dir).filter(name => name.startsWith('progress-archive-')).map(name => readFileSync(join(f.dir, name), 'utf8')).join('').split('### Local synthetic task').length - 1
    const one = `## Synthetic\n${f.block('a1b2c322', 'Local synthetic task', 'done', 13)}`
    const pending = join(f.dir, 'progress-archive.pending')
    const failPending = join(f.dir, 'fail-pending.cjs')
    writeFileSync(failPending, `
const fs = require('fs')
const orig = fs.writeFileSync
fs.writeFileSync = function(file, data, ...args) {
  if (typeof file === 'string' && file.includes('progress-archive.pending')) {
    throw new Error('SIMULATED_PENDING_WRITE_FAILURE')
  }
  return orig.call(this, file, data, ...args)
}
`)
    writeFileSync(f.path, one)
    const crashed = f.command(['--tidy', '--lang', 'en'], failPending)
    assert.notEqual(crashed.status, 0)
    assert.ok(readFileSync(f.path, 'utf8').includes('Local synthetic task'))
    assert.equal(copies(), 0)
    assert.ok(!existsSync(pending))

    const oldNote = JSON.stringify({ version: 1, boardHash: 'old-hash', entries: [{ entry: '## Old', held: 0, boardHash: 'old-hash' }] }) + '\n'
    writeFileSync(pending, oldNote)
    const crashedWithNote = f.command(['--tidy', '--lang', 'en'], failPending)
    assert.notEqual(crashedWithNote.status, 0)
    assert.ok(readFileSync(f.path, 'utf8').includes('Local synthetic task'))
    assert.equal(copies(), 0)
    assert.equal(readFileSync(pending, 'utf8'), oldNote)
  })
})

test('--tidy preserves pending recovery records across same-invocation board-rewrite retries when a twin arrives', () => {
  tidyFixture(f => {
    const copies = () => readdirSync(f.dir).filter(name => name.startsWith('progress-archive-')).map(name => readFileSync(join(f.dir, name), 'utf8')).join('').split('### Local synthetic task').length - 1
    const block1 = f.block('a1b2c360', 'Local synthetic task', 'done', 13)
    const block2 = f.block('a1b2c361', 'Local synthetic task', 'done', 13)
    const pending = join(f.dir, 'progress-archive.pending')
    const hookScript = join(f.dir, 'hook-rename.cjs')
    writeFileSync(hookScript, `
const fs = require('fs')
const origRename = fs.renameSync
let injected = false
fs.renameSync = function(from, to, ...args) {
  if (typeof to === 'string' && to.includes('progress-archive-')) {
    const result = origRename.call(this, from, to, ...args)
    if (!injected) {
      injected = true
      fs.writeFileSync(${JSON.stringify(f.path)}, ${JSON.stringify(`## Synthetic\n`)} + ${JSON.stringify(block1 + '\n')} + ${JSON.stringify(block2)})
    }
    return result
  }
  if (typeof to === 'string' && to.includes('progress.md')) {
    throw new Error('SIMULATED_BOARD_RENAME_FAILURE')
  }
  return origRename.call(this, from, to, ...args)
}
`)
    writeFileSync(f.path, `## Synthetic\n${block1}`)
    const first = f.command(['--tidy', '--lang', 'en'], hookScript)
    assert.notEqual(first.status, 0)
    const boardText = readFileSync(f.path, 'utf8')
    assert.ok(boardText.includes('a1b2c360'))
    assert.ok(boardText.includes('a1b2c361'))
    assert.equal(copies(), 2)
    assert.ok(existsSync(pending))
    const parsed = JSON.parse(readFileSync(pending, 'utf8'))
    assert.equal(parsed.entries.length, 2)

    const retry = f.command(['--tidy', '--lang', 'en'])
    assert.equal(retry.status, 0, retry.stderr)
    assert.equal(retry.stdout, 'Archived 2 tasks.\n')
    assert.ok(!readFileSync(f.path, 'utf8').includes('Local synthetic task'))
    assert.equal(copies(), 2)
    assert.ok(!existsSync(pending))
  })
})

test('--tidy with corrupted held count (held: -1) in pending note archives 1 copy before removing task', () => {
  tidyFixture(f => {
    const copies = () => readdirSync(f.dir).filter(name => name.startsWith('progress-archive-')).map(name => readFileSync(join(f.dir, name), 'utf8')).join('').split('### Local synthetic task').length - 1
    const one = `## Synthetic\n${f.block('a1b2c323', 'Local synthetic task', 'done', 13)}`
    const pending = join(f.dir, 'progress-archive.pending')
    writeFileSync(f.path, one)
    const boardHash = createHash('sha256').update(one).digest('hex')
    const savedEntry = '## Synthetic · 2026-10-16\n### Local synthetic task\n- [x] Finished'
    writeFileSync(pending, JSON.stringify({ version: 1, boardHash, entries: [{ entry: savedEntry, held: -1, boardHash }] }) + '\n')
    const result = f.command(['--tidy', '--lang', 'en'])
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout, 'Archived 1 task.\n')
    assert.ok(!readFileSync(f.path, 'utf8').includes('Local synthetic task'))
    assert.equal(copies(), 1)
    assert.ok(!existsSync(pending))
  })
})

test('--tidy refuses pre-planted symlink pending note without truncating victim file', t => {
  tidyFixture(f => {
    const one = `## Synthetic\n${f.block('a1b2c324', 'Local synthetic task', 'done', 13)}`
    writeFileSync(f.path, one)
    const victim = join(f.dir, 'victim-file.txt')
    writeFileSync(victim, 'important sensitive content')
    const pending = join(f.dir, 'progress-archive.pending')
    try {
      symlinkSync(victim, pending)
    } catch {
      t.skip('symlink creation is unavailable on this environment')
      return
    }
    const result = f.command(['--tidy', '--lang', 'en'])
    assert.notEqual(result.status, 0)
    assert.equal(readFileSync(victim, 'utf8'), 'important sensitive content')
    assert.ok(readFileSync(f.path, 'utf8').includes('Local synthetic task'))
  })
})

test('--tidy refuses directory pending note without corrupting board', () => {
  tidyFixture(f => {
    const one = `## Synthetic\n${f.block('a1b2c325', 'Local synthetic task', 'done', 13)}`
    writeFileSync(f.path, one)
    const pending = join(f.dir, 'progress-archive.pending')
    mkdirSync(pending)
    const result = f.command(['--tidy', '--lang', 'en'])
    assert.notEqual(result.status, 0)
    assert.ok(readFileSync(f.path, 'utf8').includes('Local synthetic task'))
  })
})

// The scheduled sweep records no question of its own: a board that is open has seen the file first
// (`--keys ''` does the same), and the sweep then runs beside the files that left.
const askingBoard = () => {
  const at = Date.now()
  const block = (session, title, hours) => `<!-- auto session=${session} agent=codex state=ended updated=${new Date(at - hours * 3600000).toISOString()} -->\n### ${title}\n- [x] Draft\n- [?] Publish ${title}, OK?\n<!-- /auto session=${session} -->\n`

  return `## Synthetic\n${block('a1b2c321', 'Old plan', 100)}${block('a1b2c322', 'Young plan', 50)}`
}
const sweepFiles = dir => ({
  ...questionFiles(dir),
  board: readFileSync(join(dir, 'progress.md'), 'utf8'),
  archive: readdirSync(dir).filter(name => name.startsWith('progress-archive-')).map(name => readFileSync(join(dir, name), 'utf8')).join(''),
})
const archivedCopies = files => Object.entries(files).filter(([name]) => name.startsWith('progress-questions-source-')).map(([, text]) => JSON.parse(text)).filter(copy => copy.disposition === 'archived')

test('--tidy archives a block that asks once its three days are over and its question is kept, and leaves the rest', () => {
  const board = askingBoard()
  // No board has seen the question yet, so nothing keeps it and the block stays.
  const cold = chatRun(['--tidy'], { file: () => board, inspect: sweepFiles })
  assert.equal(cold.status, 0, cold.stderr)
  assert.equal(cold.board, board)
  assert.equal(cold.archive, '')
  const seed = chatRun(['--keys', ''], { file: () => board, inspect: sweepFiles })
  assert.equal(seed.status, 0, seed.stderr)
  assert.equal(JSON.parse(seed.files['progress-questions.json']).records.length, 2)
  const swept = chatRun(['--tidy'], { file: () => board, beside: seed.files, inspect: sweepFiles })
  assert.equal(swept.status, 0, swept.stderr)
  assert.equal(swept.stdout, 'Archived 1 task.\n')
  assert.ok(!swept.board.includes('Old plan'), swept.board)
  assert.ok(swept.board.includes('Young plan'), swept.board)
  assert.ok(swept.archive.includes('Publish Old plan, OK?'), swept.archive)
  // Both questions are still in the ledger, and the archived block left a copy of its question beside it.
  const open = JSON.parse(swept.files['progress-questions.json']).records.filter(record => record.isUnresolved).map(record => record.words).sort()
  assert.deepEqual(open, ['Publish Old plan, OK?', 'Publish Young plan, OK?'])
  assert.deepEqual(archivedCopies(swept.files).map(copy => copy.record.words), ['Publish Old plan, OK?'])
  // A second sweep finds nothing more and writes nothing.
  const again = chatRun(['--tidy'], { file: () => swept.board, beside: swept.files, inspect: sweepFiles })
  assert.equal(again.status, 0, again.stderr)
  assert.equal(again.board, swept.board)
  assert.equal(again.archive, '')
  assert.deepEqual(again.files, swept.files)
})

test('--tidy keeps a block that asks when the copy of its question for the archive cannot be written', () => {
  const board = askingBoard()
  const seed = chatRun(['--keys', ''], { file: () => board, inspect: sweepFiles })
  assert.equal(seed.status, 0, seed.stderr)
  const refused = chatRun(['--tidy'], {
    file: () => board, beside: seed.files, inspect: sweepFiles,
    preload: questionFault(`const open = fs.openSync
fs.openSync = (file, ...rest) => { if (rest[0] === 'wx' && String(file).includes('-questions-source-')) throw Object.assign(new Error('denied'), { code: 'EACCES' }); return open(file, ...rest) }`),
  })
  assert.equal(refused.status, 0, refused.stderr)
  assert.equal(refused.board, board)
  assert.equal(refused.archive, '')
  assert.deepEqual(archivedCopies(refused.files), [])
  assert.deepEqual(refused.files, seed.files)
})

const sha = body => createHash('sha256').update(body).digest('hex')
const proofJson = (kind, hash) => `${JSON.stringify({ version: 1, kind, hash })}\n`

test('a page consumes a legacy acknowledgement without hiding the question asked again', { timeout: 30_000 }, async () => {
  const board = await page()
  try {
    const first = await board.call('GET', '/api/board')
    assert.equal(first.status, 200, first.body)
    const ledgerPath = board.path.replace(/\.md$/, '-questions.json')
    const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'))
    const old = ledger.records.find(record => record.words === 'Redis or Memcached?')
    assert.ok(old)
    const legacy = 'b2c3d4e5 2 Redis or Memcached?'
    const resolved = { ...old, isUnresolved: false, isWaiting: false, isPresent: false, resolvedAt: Date.now() - 1000 }
    writeFileSync(ledgerPath, `${JSON.stringify({ ...ledger, records: ledger.records.map(record => record.id === old.id ? resolved : record), legacy: { [legacy]: old.id } })}\n`)
    for (const name of readdirSync(board.dir).filter(name => name.startsWith('progress-questions-source-'))) rmSync(join(board.dir, name))
    const receipt = `${JSON.stringify({ version: 1, disposition: 'resolved', record: resolved })}\n`
    writeFileSync(join(board.dir, `progress-questions-source-${sha(receipt)}.json`), receipt)
    writeFileSync(board.path.replace(/\.md$/, '-answered.json'), `${JSON.stringify({ answered: [legacy] })}\n`)
    writeFileSync(join(board.dir, `progress-questions-retired-${sha(old.id)}.json`), proofJson('retired', sha(old.id)))
    await delay(1100)
    const response = await board.call('GET', '/api/board')
    assert.equal(response.status, 200, response.body)
    assert.equal(readFileSync(join(board.dir, `progress-questions-consumed-${sha(legacy)}.json`), 'utf8'), proofJson('consumed', sha(legacy)))
    const records = JSON.parse(readFileSync(ledgerPath, 'utf8')).records.filter(record => record.words === old.words)
    assert.equal(records.length, 2)
    assert.ok(records.some(record => record.id !== old.id && record.isUnresolved))
    const model = response.json().model
    assert.ok(model.stopped.some(row => row.title === 'Pick the cache' && row.question === 'Redis or Memcached?'), JSON.stringify(model))
    assert.ok(!model.hidden.some(item => item.text === 'Redis or Memcached?'), JSON.stringify(model.hidden))
  } finally { await board.close() }
})

test('--tidy keeps a block that asks again in the words of an answered question whose retirement was recorded, and takes it while the answer stands', () => {
  const board = askingBoard()
  const seed = chatRun(['--keys', ''], { file: () => board, inspect: sweepFiles })
  assert.equal(seed.status, 0, seed.stderr)
  const ledger = JSON.parse(seed.files['progress-questions.json'])
  const old = ledger.records.find(record => record.words === 'Publish Old plan, OK?')
  // Answered long ago, as a pane would have recorded it.
  const answered = { ...old, isUnresolved: false, isWaiting: false, isPresent: false, resolvedAt: Date.now() - 200 * 3600000 }
  const receipt = `${JSON.stringify({ version: 1, disposition: 'resolved', record: answered })}\n`
  const files = {
    ...seed.files,
    'progress-questions.json': `${JSON.stringify({ ...ledger, records: ledger.records.map(record => record.id === old.id ? answered : record) }, null, 2)}\n`,
    [`progress-questions-source-${sha(receipt)}.json`]: receipt,
  }
  // The answer still stands: the block asks what was answered, nothing is new, and the block goes.
  const standing = chatRun(['--tidy'], { file: () => board, beside: files, inspect: sweepFiles })
  assert.equal(standing.status, 0, standing.stderr)
  assert.equal(standing.stdout, 'Archived 1 task.\n')
  assert.ok(!standing.board.includes('Old plan'), standing.board)
  // The answer was retired and the agent asked the same words again before any board ran: that ask is not in the ledger, so the block stays.
  const again = chatRun(['--tidy'], { file: () => board, beside: { ...files, [`progress-questions-retired-${sha(old.id)}.json`]: proofJson('retired', sha(old.id)) }, inspect: sweepFiles })
  assert.equal(again.status, 0, again.stderr)
  assert.equal(again.board, board)
  assert.equal(again.archive, '')
  assert.deepEqual(archivedCopies(again.files), [])
})

test('the terminal board reads each question copy and proof once, however often it draws', () => {
  const board = askingBoard()
  const seed = chatRun(['--keys', ''], { file: () => board, inspect: sweepFiles })
  assert.equal(seed.status, 0, seed.stderr)
  const files = {
    ...seed.files,
    [`progress-questions-retired-${sha('an old question')}.json`]: proofJson('retired', sha('an old question')),
    [`progress-questions-consumed-${sha('an old acknowledgement')}.json`]: proofJson('consumed', sha('an old acknowledgement')),
  }
  const counted = chatRun(['--keys', 'down up down up down up'], {
    file: () => board, beside: files, inspect: sweepFiles,
    preload: questionFault(`const counts = {}
const readFile = fs.readFileSync
fs.readFileSync = (file, ...rest) => { const name = String(file); if (/-questions-(source|retired|consumed)-/.test(name)) counts[name] = (counts[name] ?? 0) + 1; return readFile(file, ...rest) }
process.on('exit', () => process.stderr.write('READS ' + JSON.stringify(counts) + '\\n'))`),
  })
  assert.equal(counted.status, 0, counted.stderr)
  const counts = Object.values(JSON.parse(/READS (.*)/.exec(counted.stderr)[1]))
  // Two copies of open questions and two proofs, each read when first listed and not again at the draws after.
  assert.equal(counts.length, 4, counted.stderr)
  assert.ok(counts.every(count => count === 1), counted.stderr)
  assert.deepEqual(counted.files, files)
})

test('the page retains the identity of a historical unanswered question on its Older shelf', async () => {
  const board = await page()
  try {
    assert.equal((await board.call('GET', '/api/board')).status, 200)
    const ledgerPath = board.path.replace(/\.md$/, '-questions.json')
    const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'))
    const question = ledger.records.find(record => record.words === 'Redis or Memcached?')
    assert.ok(question)
    assert.notEqual(question.isArchived, true)
    writeFileSync(board.path, '# Progress\n')
    const response = await board.call('GET', '/api/board')
    assert.equal(response.status, 200)
    const retained = response.json().model.older.find(item => item.text === 'Redis or Memcached?')
    assert.ok(retained, 'the historical source must remain recoverable')
    assert.equal(retained.questionId, question.id)
  } finally { await board.close() }
})

test('the page retains the identity of a historical question that remains in the main questions', async () => {
  const board = await page()
  try {
    const source = readFileSync(board.path, 'utf8')
    const working = source.replace(/state=ended updated=\S+/, `state=working updated=${new Date().toISOString()}`)
    assert.notEqual(working, source)
    writeFileSync(board.path, working)
    assert.equal((await board.call('GET', '/api/board')).status, 200)
    const ledger = JSON.parse(readFileSync(board.path.replace(/\.md$/, '-questions.json'), 'utf8'))
    const question = ledger.records.find(record => record.words === 'Redis or Memcached?')
    assert.ok(question)
    assert.notEqual(question.isArchived, true)
    writeFileSync(board.path, '# Progress\n')
    const response = await board.call('GET', '/api/board')
    assert.equal(response.status, 200)
    const retained = response.json().model.asks.find(item => item.text === 'Redis or Memcached?')
    assert.ok(retained, 'the historical source keeps its existing visible placement')
    assert.equal(retained.questionId, question.id)
  } finally { await board.close() }
})

const inboxFilesFixture = (hasWatchFailure = false) => {
  const root = mkdtempSync(join(tmpdir(), 'agent-board-inbox-files-'))
  const directory = join(root, 'files')
  mkdirSync(directory)
  const watchers = []
  const reader = recentInboxFiles({
    directory, isPersistent: true, accepts: name => name.endsWith('.json'),
    watchFiles: (_directory, changed) => {
      if (hasWatchFailure) throw new Error('synthetic watcher unavailable')
      const watcher = new EventEmitter()
      watcher.close = () => { watcher.isClosed = true; watcher.emit('close') }
      watcher.unref = () => {}
      watcher.changed = name => changed('change', name)
      watchers.push(watcher)
      return watcher
    },
  })
  const add = (name, text, at = 1) => {
    const file = join(directory, name)
    writeFileSync(file, text)
    utimesSync(file, at, at)
    return file
  }
  return { root, directory, reader, watchers, add, end: () => { reader.close(); rmSync(root, { recursive: true, force: true }) } }
}

test('empty inbox polls list membership once and discover reports that appear later', () => {
  const fixture = inboxFilesFixture()
  const originalStat = fs.statSync
  const originalList = fs.readdirSync
  const operations = []
  fs.statSync = (...args) => {
    if (args[0] === fixture.directory) operations.push('stat')
    return originalStat(...args)
  }
  fs.readdirSync = (...args) => {
    if (args[0] === fixture.directory) operations.push('readdir')
    return originalList(...args)
  }
  syncBuiltinESMExports()
  const empty = isFresh => {
    operations.length = 0
    assert.deepEqual(fixture.reader.read(isFresh), [])
    assert.deepEqual(operations, ['readdir'], 'an empty inbox needs only its membership listing')
  }
  try {
    empty(false)
    empty(true)
    fixture.add('one.json', 'first report')
    assert.equal(fixture.reader.read(false)[0].body, 'first report')
    const watcher = fixture.watchers.at(-1)
    fs.unlinkSync(join(fixture.directory, 'one.json'))
    empty(false)
    assert.equal(watcher.isClosed, true)
    renameSync(fixture.directory, join(fixture.root, 'old-files'))
    mkdirSync(fixture.directory)
    fixture.add('one.json', 'returned report')
    assert.equal(fixture.reader.read(false)[0].body, 'returned report')
  } finally {
    fs.statSync = originalStat
    fs.readdirSync = originalList
    syncBuiltinESMExports()
    fixture.end()
  }
})

test('inbox display hints keep the newest thirty reports and notice additions and removals', () => {
  const fixture = inboxFilesFixture()
  try {
    for (let index = 0; index < 35; index++) fixture.add(`${index}.json`, `report ${index}`, index + 1)
    const first = fixture.reader.read(false)
    assert.equal(first.length, 30)
    assert.equal(first[0].body, 'report 34')
    assert.equal(first.at(-1).body, 'report 5')
    fs.unlinkSync(join(fixture.directory, '34.json'))
    assert.equal(fixture.reader.read(false)[0].body, 'report 33')
    fixture.add('new.json', 'a new report', 40)
    assert.equal(fixture.reader.read(false)[0].body, 'a new report')
  } finally { fixture.end() }
})

test('inbox display hints reread changed contents with the same name size and modification time', () => {
  const fixture = inboxFilesFixture()
  try {
    fixture.add('one.json', 'first report')
    assert.equal(fixture.reader.read(false)[0].body, 'first report')
    fixture.add('one.json', 'other report')
    fixture.watchers[0].changed('one.json')
    assert.equal(fixture.reader.read(false)[0].body, 'other report')
    fixture.add('one.json', 'third report')
    fixture.watchers[0].changed(null)
    assert.equal(fixture.reader.read(false)[0].body, 'third report')
  } finally { fixture.end() }
})

test('inbox action reads bypass hints before an event arrives and forget a removed report', () => {
  const fixture = inboxFilesFixture()
  try {
    fixture.add('one.json', 'first report')
    assert.equal(fixture.reader.read(false)[0].body, 'first report')
    fixture.add('one.json', 'other report')
    assert.equal(fixture.reader.read()[0].body, 'other report')
    fs.unlinkSync(join(fixture.directory, 'one.json'))
    assert.deepEqual(fixture.reader.read(false), [])
    fixture.add('one.json', 'third report')
    assert.equal(fixture.reader.read(false)[0].body, 'third report')
  } finally { fixture.end() }
})

test('inbox without a watcher rereads mutable reports even when all file metadata stays fixed', () => {
  const fixture = inboxFilesFixture(true)
  const file = fixture.add('one.json', 'first report')
  const originalStat = fs.statSync
  const unchanged = originalStat(file)
  fs.statSync = (...args) => args[0] === file ? unchanged : originalStat(...args)
  syncBuiltinESMExports()
  try {
    assert.equal(fixture.reader.read(false)[0].body, 'first report')
    fixture.add('one.json', 'other report')
    assert.equal(fixture.reader.read(false)[0].body, 'other report')
  } finally {
    fs.statSync = originalStat
    syncBuiltinESMExports()
    fixture.end()
  }
})

test('inbox watcher failures and directory replacement keep fresh report discovery available', () => {
  for (const hasWatchFailure of [false, true]) {
    const fixture = inboxFilesFixture(hasWatchFailure)
    try {
      fixture.add('one.json', 'first report')
      assert.equal(fixture.reader.read(false)[0].body, 'first report')
      if (!hasWatchFailure) fixture.watchers[0].emit('error', new Error('synthetic watcher failed'))
      fixture.add('one.json', 'other report')
      assert.equal(fixture.reader.read(false)[0].body, 'other report')
      renameSync(fixture.directory, join(fixture.root, 'old-files'))
      mkdirSync(fixture.directory)
      fixture.add('new.json', 'a new directory')
      assert.equal(fixture.reader.read(false)[0].body, 'a new directory')
    } finally { fixture.end() }
  }
})

const questionFilesFixture = (hasWatchFailure = false, onName = () => {}) => {
  const root = mkdtempSync(join(tmpdir(), 'agent-board-question-files-'))
  const directory = join(root, 'files')
  mkdirSync(directory)
  const watchers = []
  const reader = immutableQuestionFiles({
    directory, isPersistent: true,
    accepts: name => { onName(name); return /^[a-f0-9]{64}\.question$/.test(name) },
    parse: (text, name) => sha(text) === name.slice(0, 64) ? { text } : null,
    watchFiles: (_directory, changed) => {
      if (hasWatchFailure) throw new Error('synthetic watcher unavailable')
      const watcher = new EventEmitter()
      watcher.close = () => { watcher.isClosed = true; watcher.emit('close') }
      watcher.unref = () => {}
      watcher.changed = name => changed('change', name)
      watchers.push(watcher)
      return watcher
    },
  })
  const add = text => {
    const name = `${sha(text)}.question`
    writeFileSync(join(directory, name), text)
    return name
  }
  return { root, directory, reader, watchers, add, end: () => { reader.close(); rmSync(root, { recursive: true, force: true }) } }
}

test('question companion hints validate new files and forget deleted files before they reappear', () => {
  const fixture = questionFilesFixture()
  try {
    const name = fixture.add('first immutable question')
    const first = fixture.reader.read(false)
    assert.equal(first.length, 1)
    assert.equal(fixture.reader.read(false), first)
    fs.unlinkSync(join(fixture.directory, name))
    assert.deepEqual(fixture.reader.read(false), [])
    fixture.add('first immutable question')
    const returned = fixture.reader.read(false)
    assert.deepEqual(returned, first)
    assert.notEqual(returned[0], first[0])
    fixture.add('second immutable question')
    assert.equal(fixture.reader.read(false).length, 2)
  } finally { fixture.end() }
})

test('question companion polls reuse filename validation until a listed name leaves the directory', () => {
  const checked = []
  const fixture = questionFilesFixture(false, name => checked.push(name))
  try {
    const name = fixture.add('stable filename contract')
    writeFileSync(join(fixture.directory, 'unrelated-file'), '')
    assert.equal(fixture.reader.read(false).length, 1)
    const first = checked.length
    assert.equal(fixture.reader.read(false).length, 1)
    assert.equal(checked.length, first, 'unchanged directory names repeated expensive filename validation')
    fs.unlinkSync(join(fixture.directory, name))
    assert.deepEqual(fixture.reader.read(false), [])
    fixture.add('stable filename contract')
    assert.equal(fixture.reader.read(false).length, 1)
    assert.equal(checked.length, first + 1, 'a name that returns must be checked again')
  } finally { fixture.end() }
})

test('question companion hints reread a changed file even when its size and modification time stay fixed', () => {
  const fixture = questionFilesFixture()
  try {
    const text = 'an immutable question'
    const name = fixture.add(text)
    const file = join(fixture.directory, name)
    const before = statSync(file)
    assert.equal(fixture.reader.read(false).length, 1)
    writeFileSync(file, text.replace('an', 'xx'))
    utimesSync(file, before.atime, before.mtime)
    fixture.watchers[0].changed(name)
    assert.equal(fixture.reader.read(false), null)
    writeFileSync(file, text)
    fixture.watchers[0].changed(null)
    assert.equal(fixture.reader.read(false)[0].text, text)
  } finally { fixture.end() }
})

test('question companion actions check changed metadata before a watcher event arrives', () => {
  const fixture = questionFilesFixture()
  try {
    const name = fixture.add('immutable action evidence')
    assert.equal(fixture.reader.read(false).length, 1)
    writeFileSync(join(fixture.directory, name), 'corrupted before an action')
    assert.equal(fixture.reader.read(), null)
    assert.equal(fixture.reader.read(false), null)
  } finally { fixture.end() }
})

test('question companion watcher errors and unavailable watchers fall back to full metadata checks', () => {
  for (const hasWatchFailure of [false, true]) {
    const fixture = questionFilesFixture(hasWatchFailure)
    try {
      const name = fixture.add('immutable fallback evidence')
      assert.equal(fixture.reader.read(false).length, 1)
      if (!hasWatchFailure) fixture.watchers[0].emit('error', new Error('synthetic watcher failed'))
      writeFileSync(join(fixture.directory, name), 'corrupt fallback evidence')
      assert.equal(fixture.reader.read(false), null)
    } finally { fixture.end() }
  }
})

test('question companion directory replacement reattaches the watcher and discards its old contents', () => {
  const fixture = questionFilesFixture()
  try {
    fixture.add('old directory evidence')
    assert.equal(fixture.reader.read(false).length, 1)
    renameSync(fixture.directory, join(fixture.root, 'old-files'))
    mkdirSync(fixture.directory)
    fixture.add('new directory evidence')
    assert.deepEqual(fixture.reader.read(false), [{ text: 'new directory evidence' }])
    assert.equal(fixture.watchers.length, 2)
    assert.equal(fixture.watchers[0].isClosed, true)
  } finally { fixture.end() }
})

test('a persistent page keeps question metadata work flat as immutable companions accumulate', { timeout: 30_000 }, async t => {
  const board = serveIn()
  const seed = chatRun(['--keys', ''], { file: askingBoard, inspect: sweepFiles })
  assert.equal(seed.status, 0, seed.stderr)
  writeFileSync(board.path, seed.board)
  for (const [name, text] of Object.entries(seed.files)) writeFileSync(join(board.dir, name), text)
  const probe = join(board.dir, 'question-io-counts.json')
  const preload = join(board.dir, 'question-io.cjs')
  writeFileSync(preload, questionFault(`if (process.argv.includes('--serve-child')) {
  const counts = { stat: 0, read: 0, list: 0 }
  const family = file => /-questions-(source|retired|consumed)-[a-f0-9]{64}\\.json$/.test(String(file))
  for (const name of ['statSync', 'lstatSync', 'readFileSync']) {
    const original = fs[name]
    fs[name] = (file, ...rest) => { if (family(file)) counts[name === 'readFileSync' ? 'read' : 'stat'] += 1; return original(file, ...rest) }
  }
  const list = fs.readdirSync
  fs.readdirSync = (dir, ...rest) => { if (path.resolve(String(dir)) === __dirname) counts.list += 1; return list(dir, ...rest) }
  const http = require('node:http')
  const emit = http.Server.prototype.emit
  const write = fs.writeFileSync
  let sequence = 0
  http.Server.prototype.emit = function (event, ...args) {
    if (event === 'request') args[1].once('finish', () => write(${JSON.stringify(probe)}, JSON.stringify({ sequence: ++sequence, counts })))
    return emit.call(this, event, ...args)
  }
}`))
  board.env.NODE_OPTIONS = `--require ${JSON.stringify(preload)}`
  const urls = []
  try {
    const url = board.urlOf(await board.serve())
    assert.ok(url)
    urls.push(url)
    const token = new URL(url).searchParams.get('t')
    const snapshot = () => { try { return JSON.parse(readFileSync(probe, 'utf8')) } catch { return null } }
    const poll = async () => {
      const before = snapshot()?.sequence ?? 0
      const response = await fetch(new URL('/api/board', url), { headers: { 'x-board-token': token } })
      assert.equal(response.status, 200)
      await response.arrayBuffer()
      for (let tries = 0; tries < 100; tries++) {
        const current = snapshot()
        if (current !== null && current.sequence > before) return current.counts
        await delay(10)
      }
      assert.fail('the owned page did not write its request counters')
    }
    const work = (before, after) => Object.keys(after).reduce((sum, key) => sum + after[key] - before[key], 0)
    await poll()
    const first = await poll()
    const small = work(first, await poll())
    for (let i = 0; i < 200; i++) {
      const hash = sha(`unrelated retired question ${i}`)
      writeFileSync(join(board.dir, `progress-questions-retired-${hash}.json`), proofJson('retired', hash))
    }
    await poll()
    const settled = await poll()
    const afterLarge = await poll()
    const large = work(settled, afterLarge)
    const extra = sha('one more unrelated retired question')
    writeFileSync(join(board.dir, `progress-questions-retired-${extra}.json`), proofJson('retired', extra))
    const changed = work(afterLarge, await poll())
    t.diagnostic(`question companion operations per page read: small=${small}, with 200 extra=${large}, one new=${changed}`)
    assert.ok(large <= small + 16, `metadata work grew from ${small} to ${large} operations`)
    assert.ok(changed <= small + 16, `one new companion caused ${changed} operations instead of bounded work near ${small}`)
  } finally {
    await board.end(urls)
  }
})

// What a 200 that should have been a 304 changed, so a failure names the field.
const changedFields = async (response, before) => {
  if (response.status === 304) return ''
  const after = await response.json().catch(() => null)
  const found = []
  const walk = (a, b, path) => {
    if (found.length >= 6) return
    if (a && b && typeof a === 'object' && typeof b === 'object') {
      for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) walk(a[key], b[key], `${path}.${key}`)
    } else if (JSON.stringify(a) !== JSON.stringify(b)) found.push(`${path}: ${String(JSON.stringify(a)).slice(0, 80)} -> ${String(JSON.stringify(b)).slice(0, 80)}`)
  }
  walk(before, after, '')
  return `status ${response.status}; changed ${found.join('; ') || 'nothing in the JSON'}`
}

const conditionalPollBoard = async () => {
  const board = serveIn()
  const urls = []
  try {
    const seed = chatRun(['--keys', ''], { file: askingBoard, inspect: sweepFiles })
    assert.equal(seed.status, 0, seed.stderr)
    writeFileSync(board.path, seed.board)
    for (const [name, text] of Object.entries(seed.files)) writeFileSync(join(board.dir, name), text)
    const probe = join(board.dir, 'poll-reads.json')
    const clock = join(board.dir, 'poll-clock.txt')
    // The seed and the starting command run on the real clock and date the ledger's first records.
    // A server clock before them shows those asks without a time until it passes them, a change no
    // poll made, so the server's minute starts after the real one.
    const now = (Math.floor(Date.now() / 60000) + 1) * 60000 + 10000
    writeFileSync(clock, String(now))
    const preload = join(board.dir, 'poll-reads.cjs')
    writeFileSync(preload, questionFault(`if (process.argv.includes('--serve-child')) {
  const read = fs.readFileSync
  let reads = 0
  Date.now = () => Number(read(${JSON.stringify(clock)}, 'utf8'))
  fs.readFileSync = (file, ...args) => { if (String(file) === ledger) reads += 1; return read(file, ...args) }
  const http = require('node:http')
  const emit = http.Server.prototype.emit
  http.Server.prototype.emit = function (event, ...args) {
    if (event === 'request') {
      const response = args[1]
      const end = response.end
      response.end = function (...values) {
        fs.writeFileSync(${JSON.stringify(probe)}, String(reads))
        return end.apply(this, values)
      }
    }
    return emit.call(this, event, ...args)
  }
}`))
    board.env.NODE_OPTIONS = `--require ${JSON.stringify(preload)}`
    // Exercise the installed CLI and its background child from outside the checkout.
    const output = await new Promise((done, fail) => execFile(process.execPath, [board.script, '--serve', '--no-open'], { cwd: board.dir, env: board.env, encoding: 'utf8', timeout: 20_000 }, (error, out, err) => error ? fail(new Error(`${error.message}\n${out}\n${err}`)) : done(out)))
    const url = board.urlOf(output)
    assert.ok(url)
    urls.push(url)
    const headers = { 'x-board-token': new URL(url).searchParams.get('t') }
    const poll = (etag, extra = {}) => fetch(new URL('/api/board', url), { headers: { ...headers, ...(etag ? { 'if-none-match': etag } : {}), ...extra } })
    return { ...board, url, clock, now, poll, reads: () => Number(readFileSync(probe, 'utf8')), end: () => board.end(urls) }
  } catch (error) {
    await board.end(urls)
    throw error
  }
}

test('unchanged page polls return 304 with an ETag and no body', { timeout: 30_000 }, async () => {
  const board = await conditionalPollBoard()
  try {
    const first = await board.poll()
    assert.equal(first.status, 200)
    const before = await first.json()
    assert.ok(before.model.view)
    const etag = first.headers.get('etag')
    assert.match(etag, /^W\/"[a-f0-9]{64}"$/)
    writeFileSync(board.clock, String(board.now + 3000))
    const same = await board.poll(`"another-board", ${etag.slice(2)}`)
    assert.equal(same.status, 304, await changedFields(same, before))
    assert.equal(same.headers.get('etag'), etag)
    assert.equal(await same.text(), '')
    const refused = await board.poll(etag, { 'x-board-token': 'wrong' })
    assert.equal(refused.status, 403)
    assert.equal(refused.headers.get('etag'), null)
    writeFileSync(board.clock, String(board.now + 60000))
    const minute = await board.poll(etag)
    assert.equal(minute.status, 200, 'the page clock must still refresh each minute')
    assert.notEqual(minute.headers.get('etag'), etag)
    await minute.arrayBuffer()
  } finally { await board.end() }
})

test('a changed page poll sends the full board once and then returns 304 again', { timeout: 30_000 }, async () => {
  const board = await conditionalPollBoard()
  try {
    const first = await board.poll()
    const etag = first.headers.get('etag')
    await first.arrayBuffer()
    writeFileSync(board.path, readFileSync(board.path, 'utf8') + '\n### Synthetic newly added task\n- [ ] Inspect cache\n')
    const changed = await board.poll(etag)
    assert.equal(changed.status, 200)
    const text = await changed.text()
    assert.ok(JSON.parse(text).model.view, 'the response must contain exactly one complete JSON board')
    assert.ok(text.includes('Synthetic newly added task'))
    const next = changed.headers.get('etag')
    assert.notEqual(next, etag)
    const same = await board.poll(next)
    assert.equal(same.status, 304)
    assert.equal(await same.text(), '')
  } finally { await board.end() }
})

test('an unchanged page poll does not read the question ledger again', { timeout: 30_000 }, async () => {
  const board = await conditionalPollBoard()
  try {
    const first = await board.poll()
    await first.arrayBuffer()
    const etag = first.headers.get('etag')
    for (const validator of [undefined, etag, etag]) {
      const before = board.reads()
      const response = await board.poll(validator)
      assert.equal(response.status, validator ? 304 : 200)
      await response.arrayBuffer()
      // The folder watch says nothing changed, so the ledger the first poll read is used again (#254).
      assert.equal(board.reads() - before, 0, 'an unchanged ledger must not be read again, including on a 304')
    }
  } finally { await board.end() }
})

test('the page sends its ETag and keeps its current view on a 304', { timeout: 30_000 }, async () => {
  const html = await sourcePage()
  const model = cardsModel()
  const etag = `W/"${'a'.repeat(64)}"`
  const validators = []
  let jsonReads = 0
  const dom = await pageDom(html, model, { getBoard: async options => {
    validators.push(options.headers['if-none-match'])
    if (validators.length > 1) return { ok: false, status: 304, json: async () => { throw new Error('a 304 body must never be read') } }
    return { ok: true, status: 200, headers: { get: name => name === 'etag' ? etag : null }, json: async () => { jsonReads += 1; return { model, now: 1 } } }
  } })
  await dom.settle()
  const current = dom.node('board').firstChild
  await dom.redraw(model)
  await dom.settle()
  assert.deepEqual(validators, [undefined, etag])
  assert.equal(jsonReads, 1)
  assert.equal(dom.node('board').firstChild, current, 'a 304 must preserve the rendered nodes')
  assert.equal(dom.node('offline').textContent, '')
})

test('serve: the shipped page asks again at once while it holds the board, and in 2 s without it (#359)', { timeout: 30_000 }, async () => {
  const html = await sourcePage()
  const model = cardsModel()
  const etag = `W/"${'c'.repeat(64)}"`
  const asked = []
  const dom = await pageDom(html, model, { getBoard: async options => {
    asked.push({ etag: options.headers['if-none-match'], wait: options.headers['x-board-wait'] })
    if (asked.length === 3) throw new Error('synthetic offline server')
    if (asked.length === 2) return { ok: false, status: 304, json: async () => { throw new Error('a 304 body must never be read') } }
    return { ok: true, status: 200, headers: { get: name => name === 'etag' ? etag : null }, json: async () => ({ model, now: 1 }) }
  } })
  await dom.settle()
  // The first answer brought the board and its etag: the next request goes at once and asks the server to hold it.
  assert.equal(dom.pollMs, 0)
  await dom.redraw(model)
  await dom.settle()
  assert.deepEqual(asked.slice(0, 2), [{ etag: undefined, wait: undefined }, { etag, wait: '1' }])
  // "No change" from the held request: it asks again at once, still holding the board.
  assert.equal(dom.pollMs, 0)
  await dom.redraw(model)
  await dom.settle()
  // Offline: no board to hold, so it asks in 2 s, as before (#242).
  assert.equal(asked.length, 3)
  assert.ok(dom.node('offline').textContent, 'the page says it lost the board')
  assert.equal(dom.pollMs, 2000)
})

test('the page requests a full board when reconnecting after a failed poll', async () => {
  const html = await sourcePage()
  const model = cardsModel()
  const etag = `W/"${'b'.repeat(64)}"`
  const validators = []
  const dom = await pageDom(html, model, { getBoard: async options => {
    validators.push(options.headers['if-none-match'])
    if (validators.length === 2) throw new Error('synthetic offline server')
    return { ok: true, status: 200, headers: { get: () => etag }, json: async () => ({ model, now: 1 }) }
  } })
  await dom.settle()
  await dom.redraw(model)
  await dom.settle()
  assert.ok(dom.node('offline').textContent)
  await dom.redraw(model)
  await dom.settle()
  assert.deepEqual(validators, [undefined, etag, undefined])
  assert.equal(dom.node('offline').textContent, '')
})

test('unchanged page polls reuse canonical question evidence without reparsing the ledger', { timeout: 30_000 }, async t => {
  const board = serveIn()
  const seed = chatRun(['--keys', ''], { file: askingBoard, inspect: sweepFiles })
  assert.equal(seed.status, 0, seed.stderr)
  writeFileSync(board.path, seed.board)
  for (const [name, text] of Object.entries(seed.files)) writeFileSync(join(board.dir, name), text)
  const probe = join(board.dir, 'question-allocation-counts.json')
  const preload = join(board.dir, 'question-allocation.cjs')
  writeFileSync(preload, questionFault(`if (process.argv.includes('--serve-child')) {
  const counts = { parsed: 0, ledgers: 0, captures: 0, ledgerBytes: 0, captureBytes: 0, progressScans: 0 }
  const progress = ${JSON.stringify(seed.board)}
  const split = String.prototype.split
  String.prototype.split = function (...args) { if (String(this) === progress) counts.progressScans += 1; return split.apply(this, args) }
  const parse = JSON.parse
  const stringify = JSON.stringify
  JSON.parse = (text, ...rest) => {
    const value = parse(text, ...rest)
    if (value?.version === 1 && Array.isArray(value.records)) counts.parsed += 1
    return value
  }
  JSON.stringify = (value, ...rest) => {
    const text = stringify(value, ...rest)
    if (value?.version === 1 && Array.isArray(value.records)) { counts.ledgers += 1; counts.ledgerBytes += Buffer.byteLength(text) }
    if (value?.version === 1 && value.record && value.disposition) { counts.captures += 1; counts.captureBytes += Buffer.byteLength(text) }
    return text
  }
  const http = require('node:http')
  const emit = http.Server.prototype.emit
  const write = fs.writeFileSync
  let sequence = 0
  http.Server.prototype.emit = function (event, ...args) {
    if (event === 'request') args[1].once('finish', () => write(${JSON.stringify(probe)}, stringify({ sequence: ++sequence, counts })))
    return emit.call(this, event, ...args)
  }
}`))
  board.env.NODE_OPTIONS = `--require ${JSON.stringify(preload)}`
  const urls = []
  try {
    const url = board.urlOf(await board.serve())
    assert.ok(url)
    urls.push(url)
    const token = new URL(url).searchParams.get('t')
    const snapshot = () => { try { return JSON.parse(readFileSync(probe, 'utf8')) } catch { return null } }
    const poll = async () => {
      const before = snapshot()?.sequence ?? 0
      const response = await fetch(new URL('/api/board', url), { headers: { 'x-board-token': token } })
      assert.equal(response.status, 200)
      await response.arrayBuffer()
      for (let tries = 0; tries < 100; tries++) {
        const current = snapshot()
        if (current !== null && current.sequence > before) return current.counts
        await delay(10)
      }
      assert.fail('the owned page did not write its allocation counters')
    }
    await poll()
    await poll()
    const before = await poll()
    const saved = readFileSync(join(board.dir, 'progress-questions.json'), 'utf8')
    await poll()
    await poll()
    const after = await poll()
    const delta = Object.fromEntries(Object.keys(after).map(key => [key, after[key] - before[key]]))
    t.diagnostic(`unchanged question JSON work over three page reads: ${JSON.stringify(delta)}`)
    assert.equal(delta.parsed, 0, 'unchanged validated ledger bytes were parsed again')
    assert.equal(delta.captures, 0, 'unchanged immutable captures were serialized again')
    assert.ok(delta.ledgers <= 3, `three reads serialized ${delta.ledgers} complete ledgers`)
    assert.equal(delta.progressScans, 0, 'unchanged progress source was scanned again')
    assert.equal(readFileSync(join(board.dir, 'progress-questions.json'), 'utf8'), saved)

    const old = JSON.parse(saved).records.find(record => record.isUnresolved && record.source)
    assert.ok(old)
    const copy = `${JSON.stringify({ version: 1, disposition: 'unresolved', record: { ...old, producerSources: ['synthetic-new-provenance'] } })}\n`
    writeFileSync(join(board.dir, `progress-questions-source-${sha(copy)}.json`), copy)
    await poll()
    const refreshed = JSON.parse(readFileSync(join(board.dir, 'progress-questions.json'), 'utf8')).records.find(record => record.id === old.id)
    assert.ok(refreshed.producerSources.includes('synthetic-new-provenance'))
    assert.equal(refreshed.firstObserved, old.firstObserved)
    assert.deepEqual(refreshed.source, old.source)
    const kept = `${JSON.stringify({ version: 1, disposition: 'unresolved', record: refreshed })}\n`
    const keptFile = join(board.dir, `progress-questions-source-${sha(kept)}.json`)
    assert.equal(readFileSync(keptFile, 'utf8'), kept)
    fs.unlinkSync(keptFile)
    await poll()
    // #921 queues the recreated capture instead of writing it inside the
    // poll: wait for the background flush to land it before asserting.
    for (let tries = 0; tries < 400; tries++) {
      try {
        if (readFileSync(keptFile, 'utf8') === kept) break
      } catch {}
      await delay(25)
    }
    assert.equal(readFileSync(keptFile, 'utf8'), kept, 'a removed durable source must be recreated before the ledger is accepted')
    const restored = JSON.parse(readFileSync(join(board.dir, 'progress-questions.json'), 'utf8')).records.find(record => record.id === old.id)
    assert.equal(restored.firstObserved, old.firstObserved)
    assert.deepEqual(restored.source, old.source)
  } finally {
    await board.end(urls)
  }
})

test('standalone question writes omit index whitespace while preserving every retained identity and source', () => {
  const seed = chatRun(['--keys', ''], { file: askingBoard, inspect: sweepFiles })
  assert.equal(seed.status, 0, seed.stderr)
  const ledger = JSON.parse(seed.files['progress-questions.json'])
  assert.equal(seed.files['progress-questions.json'], JSON.stringify(ledger) + '\n')
  const pretty = JSON.stringify(ledger, null, 2) + '\n'
  const files = { ...seed.files, 'progress-questions.json': pretty }
  const unchanged = chatRun(['--keys', ''], { file: () => seed.board, beside: files, inspect: sweepFiles })
  assert.equal(unchanged.status, 0, unchanged.stderr)
  assert.equal(unchanged.files['progress-questions.json'], pretty, 'unchanged existing indexes retain their original bytes')
  const extended = seed.board + '\n## Synthetic addition\n### A new synthetic question\n- [?] Continue the synthetic plan, OK?\n'
  const changed = chatRun(['--keys', ''], { file: () => extended, beside: files, inspect: sweepFiles })
  assert.equal(changed.status, 0, changed.stderr)
  const next = JSON.parse(changed.files['progress-questions.json'])
  assert.equal(changed.files['progress-questions.json'], JSON.stringify(next) + '\n')
  assert.ok(next.records.length > ledger.records.length)
  for (const old of ledger.records) {
    const kept = next.records.find(record => record.id === old.id)
    assert.ok(kept, old.id)
    for (const key of ['scope', 'firstObserved', 'incarnation', 'producer', 'producerRevisions', 'producerSources', 'source']) assert.deepEqual(kept[key], old[key], `${old.id} ${key}`)
  }
  for (const [name, text] of Object.entries(seed.files)) if (/^progress-questions-source-/.test(name)) assert.equal(changed.files[name], text, 'source capture bytes and hashes must remain unchanged')
})

test('the terminal board forgets a question copy or proof that left the folder, so one that comes back is read again', () => {
  const board = askingBoard()
  const seed = chatRun(['--keys', ''], { file: () => board, inspect: sweepFiles })
  assert.equal(seed.status, 0, seed.stderr)
  // The copy that leaves is the receipt of an answered question, which no board writes again as it does the copy of an open one.
  const ledger = JSON.parse(seed.files['progress-questions.json'])
  const old = ledger.records.find(record => record.words === 'Publish Old plan, OK?')
  const answered = { ...old, isUnresolved: false, isWaiting: false, isPresent: false, resolvedAt: Date.now() - 200 * 3600000 }
  const receipt = `${JSON.stringify({ version: 1, disposition: 'resolved', record: answered })}\n`
  const copy = `progress-questions-source-${sha(receipt)}.json`
  const retired = `progress-questions-retired-${sha('an old question')}.json`
  const files = {
    ...seed.files,
    'progress-questions.json': `${JSON.stringify({ ...ledger, records: ledger.records.map(record => record.id === old.id ? answered : record) }, null, 2)}\n`,
    [copy]: receipt,
    [retired]: proofJson('retired', sha('an old question')),
  }
  const counted = chatRun(['--keys', 'down up '.repeat(12).trim()], {
    file: () => board, beside: files, inspect: sweepFiles,
    // The copy and the proof are left out of the listing for some of the looks in the middle, and listed as before after.
    preload: questionFault(`const counts = {}
const readFile = fs.readFileSync
fs.readFileSync = (file, ...rest) => { const name = String(file); if (/-questions-(source|retired|consumed)-/.test(name)) counts[path.basename(name)] = (counts[path.basename(name)] ?? 0) + 1; return readFile(file, ...rest) }
const hidden = ${JSON.stringify([copy, retired])}
const list = fs.readdirSync
let calls = 0
fs.readdirSync = (dir, ...rest) => { const names = list(dir, ...rest); if (!Array.isArray(names) || !String(dir).endsWith('.claude')) return names; calls += 1; return calls >= 6 && calls <= 14 ? names.filter(name => !hidden.includes(name)) : names }
process.on('exit', () => process.stderr.write('READS ' + JSON.stringify(counts) + '\\n'))`),
  })
  assert.equal(counted.status, 0, counted.stderr)
  const counts = JSON.parse(/READS (.*)/.exec(counted.stderr)[1])
  // Read when first listed, and once more when it came back; the files that never left were read once.
  assert.equal(counts[copy], 2, counted.stderr)
  assert.equal(counts[retired], 2, counted.stderr)
  for (const [name, count] of Object.entries(counts)) if (name !== copy && name !== retired) assert.equal(count, 1, counted.stderr)
})

test('--tidy starts again from the new text when another agent writes progress.md while it keeps a question', () => {
  const board = askingBoard()
  const seed = chatRun(['--keys', ''], { file: () => board, inspect: sweepFiles })
  assert.equal(seed.status, 0, seed.stderr)
  const added = '### Added by another agent\n- [ ] Not seen by the sweep\n'
  // Another agent appends to progress.md just as the sweep writes the copy of the old block's question for the archive.
  const swept = chatRun(['--tidy'], {
    file: () => board, beside: seed.files, inspect: sweepFiles,
    preload: questionFault(`const board = path.join(__dirname, 'progress.md')
const open = fs.openSync
let isChanged = false
fs.openSync = (file, ...rest) => {
  if (!isChanged && rest[0] === 'wx' && String(file).includes('-questions-source-')) {
    isChanged = true
    fs.appendFileSync(board, ${JSON.stringify(added)})
  }
  return open(file, ...rest)
}`),
  })
  assert.equal(swept.status, 0, swept.stderr)
  assert.equal(swept.stdout, 'Archived 1 task.\n')
  assert.ok(swept.board.includes('Added by another agent'), swept.board)
  assert.ok(!swept.board.includes('Old plan'), swept.board)
  assert.ok(swept.board.includes('Young plan'), swept.board)
  assert.equal(swept.archive.split('Publish Old plan, OK?').length - 1, 1, swept.archive)
  // The second try writes its own copy of the question, which now carries what the first one's copy added to the ledger.
  assert.deepEqual([...new Set(archivedCopies(swept.files).map(copy => copy.record.words))], ['Publish Old plan, OK?'])
})

test('--tidy on a board that changes on its first two tries archives the done block on the third and keeps the block that asks, and says the file was not updated when it changes on all three', () => {
  const at = Date.now()
  const done = `<!-- auto session=a1b2c323 agent=codex state=done updated=${new Date(at - 20 * 3600000).toISOString()} -->\n### Finished plan\n- [x] Ship it\n<!-- /auto session=a1b2c323 -->\n`
  const board = `${askingBoard()}${done}`
  const seed = chatRun(['--keys', ''], { file: () => board, inspect: sweepFiles })
  assert.equal(seed.status, 0, seed.stderr)
  // Another agent adds a task each time the sweep writes a copy of a question (`copy`), or each
  // time it is about to replace progress.md (`rename`).
  const busy = at => questionFault(`const board = path.join(__dirname, 'progress.md')
const open = fs.openSync
let n = 0
fs.openSync = (file, ...rest) => {
  const name = path.basename(String(file))
  if (rest[0] === 'wx' && (${JSON.stringify(at)} === 'copy' ? name.includes('-questions-source-') : name.startsWith('progress.md.') && name.endsWith('.board-tmp'))) {
    n += 1
    fs.appendFileSync(board, '### Added by another agent ' + n + '\\n- [ ] Not seen by the sweep\\n')
  }
  return open(file, ...rest)
}`)
  // Every try that checks the block that asks finds the board changed; the third does not check it.
  const swept = chatRun(['--tidy'], { file: () => board, beside: seed.files, inspect: sweepFiles, preload: busy('copy') })
  assert.equal(swept.status, 0, swept.stderr)
  assert.equal(swept.stdout, 'Archived 1 task.\n')
  assert.ok(swept.archive.includes('Finished plan'), swept.archive)
  assert.ok(!swept.board.includes('Finished plan'), swept.board)
  // The third try leaves the block that asks where it is; the next quiet sweep takes it.
  assert.ok(swept.board.includes('Old plan'), swept.board)
  assert.ok(!swept.archive.includes('Old plan'), swept.archive)
  assert.ok(swept.board.includes('Added by another agent 2'), swept.board)
  assert.ok(!swept.board.includes('Added by another agent 3'), swept.board)
  // Changed on every try, the sweep writes nothing over the other agent's task and says so.
  const stuck = chatRun(['--tidy'], { file: () => board, beside: seed.files, inspect: sweepFiles, preload: busy('rename') })
  assert.equal(stuck.status, 1, stuck.stdout)
  assert.match(`${stuck.stdout}${stuck.stderr}`, /Couldn't safely read or update your progress file/)
  assert.ok(stuck.board.includes('Added by another agent 3'), stuck.board)
  assert.ok(stuck.board.includes('Finished plan'), stuck.board)
})

test('--tidy takes a block that asks on its last try when an earlier try archived it and it reads the same, and leaves one that changed since', () => {
  const at = Date.now()
  const done = `<!-- auto session=a1b2c323 agent=codex state=done updated=${new Date(at - 20 * 3600000).toISOString()} -->\n### Finished plan\n- [x] Ship it\n<!-- /auto session=a1b2c323 -->\n`
  const board = `${askingBoard()}${done}`
  const seed = chatRun(['--keys', ''], { file: () => board, inspect: sweepFiles })
  assert.equal(seed.status, 0, seed.stderr)
  // Another agent writes progress.md twice: as the first try writes the archive, so that try starts
  // again, and as the second try checks the question, so the third is the last. With `isChanged`,
  // the second write also adds a step to the block that asks, after both checks read it.
  const twice = isChanged => questionFault(`const board = path.join(__dirname, 'progress.md')
const open = fs.openSync
let archives = 0
let copies = 0
fs.openSync = (file, ...rest) => {
  const name = path.basename(String(file))
  if (rest[0] === 'wx' && name.startsWith('progress-archive-') && name.endsWith('.board-tmp') && ++archives === 1) fs.appendFileSync(board, '### Added during the archive write\\n- [ ] Not seen by the sweep\\n')
  if (rest[0] === 'wx' && name.includes('-questions-source-') && ++copies === 2) {
    const text = fs.readFileSync(board, 'utf8') + '### Added during the question check\\n- [ ] Not seen either\\n'
    fs.writeFileSync(board, ${isChanged} ? text.replace('- [x] Draft\\n- [?] Publish Old plan', '- [x] Draft\\n- [x] Read it again\\n- [?] Publish Old plan') : text)
  }
  return open(file, ...rest)
}`)
  const swept = chatRun(['--tidy'], { file: () => board, beside: seed.files, inspect: sweepFiles, preload: twice(false) })
  assert.equal(swept.status, 0, swept.stderr)
  // The first try archived the old block; the last one takes it out of the file, so it is counted once and is in one place.
  assert.equal(swept.stdout, 'Archived 2 tasks.\n')
  assert.ok(!swept.board.includes('Old plan'), swept.board)
  assert.ok(!swept.board.includes('Finished plan'), swept.board)
  assert.ok(swept.board.includes('Young plan'), swept.board)
  assert.ok(swept.board.includes('Added during the archive write') && swept.board.includes('Added during the question check'), swept.board)
  assert.equal(swept.archive.split('Publish Old plan, OK?').length - 1, 1, swept.archive)
  assert.equal(swept.archive.split('Finished plan').length - 1, 1, swept.archive)
  // Changed since the first try archived it, the block stays for the next sweep, and its newer text is not archived unchecked.
  const changed = chatRun(['--tidy'], { file: () => board, beside: seed.files, inspect: sweepFiles, preload: twice(true) })
  assert.equal(changed.status, 0, changed.stderr)
  assert.ok(changed.board.includes('- [x] Read it again\n- [?] Publish Old plan, OK?'), changed.board)
  assert.ok(!changed.board.includes('Finished plan'), changed.board)
  assert.equal(changed.archive.split('Publish Old plan, OK?').length - 1, 1, changed.archive)
  assert.ok(!changed.archive.includes('Read it again'), changed.archive)
})

test('--tidy tells the blocks of two sessions with one title apart when it keeps their questions', () => {
  const at = Date.now()
  const block = (session, state, hours, steps) => `<!-- auto session=${session} agent=codex state=${state} updated=${new Date(at - hours * 3600000).toISOString()} -->\n### Shared plan\n${steps}\n<!-- /auto session=${session} -->\n`
  const first = block('a1b2c331', 'ended', 100, '- [x] Draft\n- [?] First session question, OK?')
  const quiet = `## Synthetic\n${first}${block('a1b2c332', 'working', 1, '- [~] Work')}`
  const asking = `## Synthetic\n${first}${block('a1b2c332', 'working', 1, '- [~] Work\n- [?] Second session question, OK?')}`
  // The second session asks after the ledger was written: its question is not in the ledger yet, and it is not the first block's to wait for.
  const early = chatRun(['--keys', ''], { file: () => quiet, inspect: sweepFiles })
  assert.equal(early.status, 0, early.stderr)
  const unseen = chatRun(['--tidy'], { file: () => asking, beside: early.files, inspect: sweepFiles })
  assert.equal(unseen.status, 0, unseen.stderr)
  assert.equal(unseen.stdout, 'Archived 1 task.\n')
  assert.ok(!unseen.board.includes('First session question'), unseen.board)
  assert.ok(unseen.board.includes('Second session question'), unseen.board)
  assert.deepEqual(archivedCopies(unseen.files).map(copy => copy.record.words), ['First session question, OK?'])
  // With both questions in the ledger, only the first block's gets a copy for the archive.
  const both = chatRun(['--keys', ''], { file: () => asking, inspect: sweepFiles })
  assert.equal(both.status, 0, both.stderr)
  const swept = chatRun(['--tidy'], { file: () => asking, beside: both.files, inspect: sweepFiles })
  assert.equal(swept.status, 0, swept.stderr)
  assert.equal(swept.stdout, 'Archived 1 task.\n')
  assert.ok(swept.board.includes('Second session question'), swept.board)
  assert.deepEqual(archivedCopies(swept.files).map(copy => copy.record.words), ['First session question, OK?'])
})

test('--tidy archives a working or waiting block that asks after seven days without a report and keeps it inside them, with the question kept', () => {
  const at = Date.now()
  const block = (session, state, hours) => `<!-- auto session=${session} agent=codex state=${state} updated=${new Date(at - hours * 3600000).toISOString()} -->\n### Plan ${session}\n- [?] Question of ${session}, OK?\n<!-- /auto session=${session} -->\n`
  const board = `## Synthetic\n${block('a1b2c341', 'waiting', 100)}${block('a1b2c342', 'working', 24 * 40)}${block('a1b2c343', 'ended', 100)}${block('a1b2c344', 'waiting', 144)}${block('a1b2c345', 'waiting', 24 * 8)}`
  const seed = chatRun(['--keys', ''], { file: () => board, inspect: sweepFiles })
  assert.equal(seed.status, 0, seed.stderr)
  const swept = chatRun(['--tidy'], { file: () => board, beside: seed.files, inspect: sweepFiles })
  assert.equal(swept.status, 0, swept.stderr)
  assert.equal(swept.stdout, 'Archived 3 tasks.\n')
  assert.ok(swept.board.includes('a1b2c341') && swept.board.includes('a1b2c344'), swept.board)
  for (const session of ['a1b2c342', 'a1b2c343', 'a1b2c345']) {
    assert.ok(!swept.board.includes(session), swept.board)
    assert.ok(swept.archive.includes(`Question of ${session}, OK?`), swept.archive)
  }
  assert.deepEqual(archivedCopies(swept.files).map(copy => copy.record.words).sort(), ['Question of a1b2c342, OK?', 'Question of a1b2c343, OK?', 'Question of a1b2c345, OK?'])
})

test('--tidy reports scheduled ages in every language and takes precedence over interactive modes', () => {
  const expected = {
    en: EN.tidyScheduledNothing,
    'zh-TW': ZH_TW.tidyScheduledNothing,
    'zh-CN': ZH_CN.tidyScheduledNothing,
  }
  for (const lang of ['en', 'zh-TW', 'zh-CN']) tidyFixture(f => {
    writeFileSync(f.path, `## Synthetic\n${f.block('a1b2c313', 'Done at the boundary', 'done', 12)}${f.block('a1b2c314', 'Stopped at the boundary', 'ended', 72)}### Unobserved manual\n- [x] Finished\n`)
    const guard = join(f.dir, 'no-interactive.cjs')
    // A precedence regression must fail without starting a server, browser or watch timer.
    writeFileSync(guard, "const cp = require('node:child_process'); const fail = () => { throw Error('UNEXPECTED_INTERACTIVE_PROCESS') }; for (const key of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) cp[key] = fail; require('node:module').syncBuiltinESMExports(); global.setInterval = fail;\n")
    const before = f.snapshot()
    for (const mode of [[], ['--serve'], ['--watch'], ['--html']]) {
      const result = f.command(['--tidy', '--lang', lang, ...mode], guard)
      assert.equal(result.error, undefined)
      assert.equal(result.status, 0, result.stderr)
      assert.equal(result.stdout, `${expected[lang]}\n`)
      assert.equal(result.stderr, '')
      assert.deepEqual(f.snapshot(), before)
    }
  })
})

const largeManualBoard = () => {
  const source = `## Synthetic\n### Finished one\n- [x] Last step\n### Finished two\n- [x] Last step\n### Still open\n> Context: ${'synthetic '.repeat(60_000)}\n- [ ] Next step\n`
  const key = title => createHash('sha256').update(JSON.stringify(['Synthetic', title, [['done', 'Last step']]])).digest('hex')
  const seen = JSON.stringify({ seen: {
    [SWEEP_ARMED_KEY]: TIDY_NOW - 4 * 86400000,
    [key('Finished one')]: TIDY_NOW - 4 * 86400000,
    [key('Finished two')]: TIDY_NOW - 4 * 86400000,
  } })
  return { source, seen }
}

test('the size warning is one sentence with one Clean up button and its numbers sit in the details line', { timeout: 30_000 }, async () => {
  const { source, seen } = largeManualBoard()
  const block = `<!-- auto session=464c0002 agent=codex state=done updated=${new Date(TIDY_NOW - 13 * 3600000).toISOString()} -->\n### Finished agent block\n- [x] Last step\n<!-- /auto session=464c0002 -->\n`
  for (const [lang, s] of [['en', EN], ['zh-TW', ZH_TW], ['zh-CN', ZH_CN]]) {
    const board = await page('', {}, ['--lang', lang], TIDY_NOW)
    try {
      writeFileSync(board.path, source + block)
      writeFileSync(join(board.dir, 'progress-seen.json'), seen)
      let model = (await board.call('GET', '/api/board')).json().model
      assert.equal(model.warning, s.boardLarge)
      assert.equal(model.isLarge, true)
      assert.equal(model.details, [s.progressLarge(Math.round(Buffer.byteLength(source + block) / 1024), 512), s.canArchive(2)].join(' · '))
      const html = (await board.call('GET', `/?t=${board.token}`)).body
      const dom = await pageDom(html, model, {
        currentModel: () => model,
        post: async ({ path, body }) => {
          const response = await board.call('POST', path, { body })
          model = (await board.call('GET', '/api/board')).json().model
          return { ok: response.status === 200, json: async () => response.json() }
        },
      })
      const boardText = dom.node('board').textContent
      assert.ok(!boardText.includes(s.boardLarge))
      assert.ok(!boardText.includes(model.details))
      const storage = dom.node('settings-storage')
      const storageActs = dom.node('settings-storage-acts')
      assert.equal(storage.hidden, false)
      assert.equal(dom.node('settings-storage-line').textContent, model.details)
      const buttons = pressWalk(storageActs).filter(node => node.tag === 'button' && node.textContent === s.cleanUp)
      assert.equal(buttons.length, 1)
      buttons[0].click()
      await dom.settle()
      assert.deepEqual(dom.requests.map(request => request.path), ['/api/clean'])
      assert.ok(storageActs.textContent.includes(s.tidyMoved(3)))
      assert.equal(readFileSync(board.path, 'utf8'), source.replace('### Finished one\n- [x] Last step\n### Finished two\n- [x] Last step\n', ''))
      const archive = readFileSync(join(board.dir, 'progress-archive-2026-10.md'), 'utf8')
      assert.ok(archive.includes('### Finished agent block'))
      assert.ok(archive.includes('Finished one') && archive.includes('Finished two') && !archive.includes('Still open'))
      assert.ok(!model.details.includes(s.canArchive(2)), model.details)
    } finally { await board.close() }
  }
})

test('Clean up archives the finished hand-kept tasks it counted and nothing open', { timeout: 30_000 }, async () => {
  const day = 86400000
  const due = '### Due one\n- [x] Finished\n### Due two\n- [x] Finished\n'
  const remaining = `### Recently finished\n- [x] Finished\n### Still open\n> Context: ${'synthetic '.repeat(60_000)}\n- [ ] Next step\n### Still asking\n- [x] Prepared\n- [?] Proceed, OK?\n`
  const block = `<!-- auto session=464d0001 agent=codex state=done updated=${new Date(TIDY_NOW - 13 * 3600000).toISOString()} -->\n### Finished agent block\n- [x] Finished\n<!-- /auto session=464d0001 -->\n`
  const key = (title, steps) => createHash('sha256').update(JSON.stringify(['Synthetic', title, steps])).digest('hex')
  const seen = JSON.stringify({ seen: {
    [SWEEP_ARMED_KEY]: TIDY_NOW - 5 * day,
    [key('Due one', [['done', 'Finished']])]: TIDY_NOW - 4 * day,
    [key('Due two', [['done', 'Finished']])]: TIDY_NOW - 4 * day,
    [key('Recently finished', [['done', 'Finished']])]: TIDY_NOW - 2 * day,
    [key('Still asking', [['done', 'Prepared'], ['waiting', 'Proceed, OK?']])]: TIDY_NOW - 10 * day,
  } })
  for (const [lang, s] of [['en', EN], ['zh-TW', ZH_TW], ['zh-CN', ZH_CN]]) {
    const board = await page('', {}, ['--lang', lang], TIDY_NOW)
    try {
      writeFileSync(board.path, `## Synthetic\n${due}${remaining}${block}`)
      writeFileSync(join(board.dir, 'progress-seen.json'), seen)
      let model = (await board.call('GET', '/api/board')).json().model
      assert.equal(model.warning, s.boardLarge)
      assert.equal(model.isCleanable, true)
      assert.equal(model.details.split(' · ').at(-1), s.canArchive(2))
      const html = (await board.call('GET', `/?t=${board.token}`)).body
      const dom = await pageDom(html, model, {
        currentModel: () => model,
        post: async ({ path, body }) => {
          const response = await board.call('POST', path, { body })
          model = (await board.call('GET', '/api/board')).json().model
          return { ok: response.status === 200, json: async () => response.json() }
        },
      })
      const storageActs = dom.node('settings-storage-acts')
      const cleanButtons = () => pressWalk(storageActs).filter(node => node.tag === 'button' && node.textContent === s.cleanUp)
      assert.equal(cleanButtons().length, 1)
      cleanButtons()[0].click()
      await dom.settle()
      assert.deepEqual(dom.requests.map(request => request.path), ['/api/clean'])
      assert.ok(storageActs.textContent.includes(s.tidyMoved(3)))
      assert.equal(readFileSync(board.path, 'utf8'), `## Synthetic\n${remaining}`)
      const archive = readFileSync(join(board.dir, 'progress-archive-2026-10.md'), 'utf8')
      const done = new Date(TIDY_NOW - 4 * day)
      const doneDay = `${done.getFullYear()}-${String(done.getMonth() + 1).padStart(2, '0')}-${String(done.getDate()).padStart(2, '0')}`
      for (const title of ['Due one', 'Due two']) assert.ok(archive.includes(`## Synthetic · ${doneDay}\n### ${title}\n- [x] Finished`), archive)
      assert.ok(archive.includes('### Finished agent block\n- [x] Finished'))
      for (const title of ['Recently finished', 'Still open', 'Still asking']) assert.ok(!archive.includes(title), archive)
      assert.ok(!model.details.includes(s.canArchive(1)) && !model.details.includes(s.canArchive(2)), model.details)
      const snapshot = () => Object.fromEntries(readdirSync(board.dir).filter(name => statSync(join(board.dir, name)).isFile()).map(name => [name, readFileSync(join(board.dir, name))]))
      const before = snapshot()
      cleanButtons()[0].click()
      await dom.settle()
      assert.ok(storageActs.textContent.includes(s.tidyScheduledNothing))
      assert.deepEqual(snapshot(), before)
    } finally { await board.close() }
  }
})

test('Clean up on the page changes no file when the seen file cannot be read', { timeout: 15_000 }, async () => {
  const board = await page('', {}, [], TIDY_NOW)
  try {
    const { source, seen } = largeManualBoard()
    const block = `<!-- auto session=464d0002 agent=codex state=done updated=${new Date(TIDY_NOW - 13 * 3600000).toISOString()} -->\n### Due agent block\n- [x] Finished\n<!-- /auto session=464d0002 -->\n`
    writeFileSync(board.path, source + block)
    const record = join(board.dir, 'progress-seen.json')
    writeFileSync(record, seen)
    // The page's own reads would heal a damaged record (as they always have), so the press is
    // made straight after the damage, with no read of the board in between.
    assert.equal((await board.call('GET', '/api/board')).status, 200)
    const snapshot = () => Object.fromEntries(readdirSync(board.dir).filter(name => statSync(join(board.dir, name)).isFile()).map(name => [name, readFileSync(join(board.dir, name))]))
    for (const text of ['{"seen":', '{"seen":[]}']) {
      writeFileSync(record, text)
      utimesSync(record, (TIDY_NOW - 60_000) / 1000, (TIDY_NOW - 60_000) / 1000)
      const before = snapshot()
      const response = await board.call('POST', '/api/clean', { body: {} })
      assert.equal(response.status, 200)
      assert.equal(response.json().note, EN.cleanSeenUnreadable)
      assert.deepEqual(snapshot(), before)
    }
  } finally { await board.close() }
})

test('a small page offers Clean up for its archive count and keeps the result after the button goes away', { timeout: 15_000 }, async () => {
  const board = await page('', {}, [], TIDY_NOW)
  try {
    const { source, seen } = largeManualBoard()
    writeFileSync(board.path, source.replace('synthetic '.repeat(60_000), 'Small board'))
    writeFileSync(join(board.dir, 'progress-seen.json'), seen)
    let model = (await board.call('GET', '/api/board')).json().model
    assert.equal(model.isLarge, undefined)
    assert.equal(model.warning, undefined)
    assert.equal(model.isCleanable, true)
    assert.equal(model.details, EN.canArchive(2))
    const html = (await board.call('GET', `/?t=${board.token}`)).body
    const dom = await pageDom(html, model, {
      currentModel: () => model,
      post: async ({ path, body }) => {
        const response = await board.call('POST', path, { body })
        model = (await board.call('GET', '/api/board')).json().model
        return { ok: response.status === 200, json: async () => response.json() }
      },
    })
    assert.equal(dom.buttons().filter(button => button.textContent === EN.cleanUp).length, 1)
    assert.ok(!dom.node('board').textContent.includes(EN.boardLarge))
    dom.buttons().find(button => button.textContent === EN.cleanUp).click()
    await dom.settle()
    assert.equal(model.isCleanable, undefined)
    assert.equal(model.details, undefined)
    assert.equal(dom.buttons().filter(button => button.textContent === EN.cleanUp).length, 0)
    assert.ok(dom.node('board').textContent.includes(EN.tidyMoved(2)))
  } finally { await board.close() }
})

test('Settings cleanup keeps button focus across redraws and keeps its result when crossing below the size limit', { timeout: 15_000 }, async () => {
  const { seen } = largeManualBoard()
  const bigFinished = `## Synthetic\n### Finished one\n> Context: ${'synthetic '.repeat(60_000)}\n- [x] Last step\n### Finished two\n- [x] Last step\n### Still open\n- [ ] Next step\n`
  const board = await page('', {}, [], TIDY_NOW)
  try {
    writeFileSync(board.path, bigFinished)
    writeFileSync(join(board.dir, 'progress-seen.json'), seen)
    let model = (await board.call('GET', '/api/board')).json().model
    assert.equal(model.isLarge, true)
    assert.equal(model.isCleanable, true)
    const html = (await board.call('GET', `/?t=${board.token}`)).body
    const dom = await pageDom(html, model, {
      currentModel: () => model,
      post: async ({ path, body }) => {
        if (path !== '/api/clean') return { ok: true, json: async () => ({ ok: true, agents: [] }) }
        const response = await board.call('POST', path, { body })
        model = (await board.call('GET', '/api/board')).json().model
        return { ok: response.status === 200, json: async () => response.json() }
      },
    })
    dom.node('settings-toggle').click()
    const storageActs = dom.node('settings-storage-acts')
    const button = pressWalk(storageActs).find(node => node.tag === 'button' && node.textContent === EN.cleanUp)
    assert.ok(button)
    button.focus()
    assert.equal(dom.active(), button)
    await dom.redraw({ ...model })
    assert.equal(dom.active(), button, 'Clean up button keeps focus across board redraws')
    const sameButton = pressWalk(storageActs).find(node => node.tag === 'button' && node.textContent === EN.cleanUp)
    assert.equal(sameButton, button)

    button.click()
    await dom.settle()
    assert.equal(model.isLarge, undefined)
    assert.equal(dom.node('settings-storage').hidden, false, 'Settings keeps cleanup result visible after crossing below size limit')
    assert.ok(storageActs.textContent.includes(EN.tidyMoved(2)))
    assert.ok(!dom.node('board').textContent.includes(EN.tidyMoved(2)))
    dom.node('settings-close').click()
    assert.equal(dom.node('settings-storage').hidden, true)
  } finally { await board.close() }
})

test('terminal and JSON size warnings keep translated numbers in the details line without a Clean up action', () => {
  const { source, seen } = largeManualBoard()
  for (const [lang, s] of [['en', EN], ['zh-TW', ZH_TW], ['zh-CN', ZH_CN]]) {
    const details = [s.progressLarge(Math.round(Buffer.byteLength(source) / 1024), 512), s.canArchive(2)].join(' · ')
    for (const args of [[], ['--chat']]) {
      const result = chatRun(args, { file: () => source, lang, beside: { 'progress-seen.json': seen }, change: text => `Date.now = () => ${TIDY_NOW}\n${text}` })
      assert.equal(result.status, 0, result.stderr)
      assert.ok(result.stdout.includes(s.boardLarge), result.stdout)
      assert.ok(result.stdout.includes(details), result.stdout)
      assert.ok(!result.stdout.includes(s.cleanUp), result.stdout)
      assert.deepEqual(result.modified, [])
      assert.deepEqual(result.wrote, [])
    }
    const document = jsonRun({ file: source, lang, beside: { 'progress-seen.json': seen }, now: TIDY_NOW })
    assert.deepEqual(document.notices, [s.boardLarge, details])
  }
})

test("the page's server runs the hourly sweep and writes nothing when the seen file cannot be read", { timeout: 15_000 }, async () => {
  const source = '## Synthetic\n### Finished manual\n- [x] Last step\n'
  const block = `<!-- auto session=464c0003 agent=codex state=done updated=${new Date(TIDY_NOW - 13 * 3600000).toISOString()} -->\n### Old agent block\n- [x] Last step\n<!-- /auto session=464c0003 -->\n`
  const board = await page('', { AGENT_BOARD_SWEEP_MS: '100' }, [], TIDY_NOW, BOARD_SCRIPT, (dir, path) => {
    const record = join(dir, 'progress-seen.json')
    const archive = join(dir, 'progress-archive-2026-10.md')
    writeFileSync(path, source + block)
    writeFileSync(archive, '# Progress archive\n\nEarlier synthetic work\n')
    writeFileSync(record, '{"seen":')
    // The fixed test clock must see this as a young interrupted write, not stale damage.
    utimesSync(record, TIDY_NOW / 1000, TIDY_NOW / 1000)
  })
  try {
    const record = join(board.dir, 'progress-seen.json')
    const archive = join(board.dir, 'progress-archive-2026-10.md')
    const snapshot = () => Object.fromEntries(readdirSync(board.dir).filter(name => name === 'progress.md' || name === 'progress-seen.json' || name.startsWith('progress-archive-')).map(name => [name, readFileSync(join(board.dir, name))]))
    const before = snapshot()
    await delay(1500)
    assert.deepEqual(snapshot(), before)
    // Damaged for good (older than a write in progress) or the wrong shape: still nothing is written.
    for (const text of ['not json at all', '{"seen":[]}']) {
      // A sweep must not see the empty file a direct write exposes before its contents are written.
      const next = `${record}.next`
      writeFileSync(next, text)
      utimesSync(next, (TIDY_NOW - 60_000) / 1000, (TIDY_NOW - 60_000) / 1000)
      renameSync(next, record)
      const damaged = snapshot()
      await delay(600)
      assert.deepEqual(snapshot(), damaged)
    }
    const key = createHash('sha256').update(JSON.stringify(['Synthetic', 'Finished manual', [['done', 'Last step']]])).digest('hex')
    writeFileSync(record, JSON.stringify({ seen: { [SWEEP_ARMED_KEY]: TIDY_NOW - 4 * 86400000, [key]: TIDY_NOW - 4 * 86400000 } }))
    for (let attempts = 0; attempts < 50 && readFileSync(board.path, 'utf8').includes('Old agent block'); attempts++) await delay(100)
    assert.equal(readFileSync(board.path, 'utf8'), source)
    const history = readFileSync(archive, 'utf8')
    assert.ok(history.includes('### Old agent block'))
    assert.ok(!history.includes('### Finished manual'))
    const model = (await board.call('GET', '/api/board')).json().model
    assert.equal(model.details, EN.canArchive(1))
  } finally { await board.close() }
})

test('in its first release the sweep counts the tasks it would archive and moves none', () => tidyFixture(f => {
  const day = 24 * 3600000
  const items = [
    ['Due one', 'x'], ['Due two', '-'], ['Fresh', 'x'],
    ['Unknown', 'x'], ['Future', 'x'], ['Still waiting', '?'],
  ]
  writeFileSync(f.path, `## Synthetic\n${items.map(([title, mark]) => `### ${title}\n- [${mark}] Last step\n`).join('')}`)
  const key = (title, status = 'done') => createHash('sha256').update(JSON.stringify(['Synthetic', title, [[status, 'Last step']]])).digest('hex')
  const seen = {
    [SWEEP_ARMED_KEY]: TIDY_NOW - 4 * day,
    [key('Due one')]: TIDY_NOW - 10 * day,
    [key('Due two', 'cancelled')]: TIDY_NOW - 4 * day,
    [key('Fresh')]: TIDY_NOW - 2 * day,
    [key('Future')]: TIDY_NOW + day,
    [key('Still waiting', 'waiting')]: TIDY_NOW - 10 * day,
  }
  const record = join(f.dir, 'progress-seen.json')
  const archive = join(f.dir, 'progress-archive-2026-10.md')
  writeFileSync(archive, '# Progress archive\n\nEarlier synthetic work\n')
  writeFileSync(record, JSON.stringify({ seen }))
  for (const isArmed of [true, false]) {
    if (!isArmed) {
      delete seen[SWEEP_ARMED_KEY]
      writeFileSync(record, JSON.stringify({ seen }))
    }
    const before = f.snapshot()
    const tidy = f.command()
    assert.equal(tidy.status, 0, tidy.stderr)
    assert.equal(tidy.stdout.trim(), isArmed ? EN.canArchive(2) : EN.tidyScheduledNothing)
    assert.deepEqual(f.snapshot(), before)
    const chat = f.command(['--chat'])
    assert.equal(chat.status, 0, chat.stderr)
    assert.equal(chat.stdout.includes(EN.canArchive(2)), isArmed, chat.stdout)
    assert.equal(chat.stdout.includes('can be archived'), isArmed, chat.stdout)
    assert.deepEqual(f.snapshot(), before)
  }
}))

test('counting a CRLF board keeps every remaining line CRLF on Windows', () => tidyFixture(f => {
  const source = '## Synthetic\r\n### Finished\r\n- [x] Last step\r\n### Open\r\n- [ ] Next step\r\n'
  const key = createHash('sha256').update(JSON.stringify(['Synthetic', 'Finished', [['done', 'Last step']]])).digest('hex')
  writeFileSync(f.path, source)
  writeFileSync(join(f.dir, 'progress-seen.json'), JSON.stringify({ seen: { [SWEEP_ARMED_KEY]: TIDY_NOW - 4 * 86400000, [key]: TIDY_NOW - 4 * 86400000 } }))
  const before = f.snapshot()
  const chat = f.command(['--chat'])
  assert.equal(chat.status, 0, chat.stderr)
  assert.ok(chat.stdout.includes(EN.canArchive(1)), chat.stdout)
  assert.deepEqual(f.snapshot(), before)
  assert.equal(readFileSync(f.path, 'utf8'), source)
  assert.doesNotMatch(readFileSync(f.path, 'utf8'), /(?<!\r)\n/)
}))

test('--tidy counts recorded manual completion ages and preserves unknown or future observations', () => tidyFixture(f => {
  const titles = ['Old manual', 'Fresh manual', 'Unknown manual', 'Future manual']
  writeFileSync(f.path, `## Synthetic\n${titles.map(title => `### ${title}\n- [x] Finished\n`).join('')}`)
  const key = title => createHash('sha256').update(JSON.stringify(['Synthetic', title, [['done', 'Finished']]])).digest('hex')
  const record = JSON.stringify({ seen: {
    [SWEEP_ARMED_KEY]: TIDY_NOW - 4 * 24 * 3600000,
    [key('Old manual')]: TIDY_NOW - 3 * 24 * 3600000,
    [key('Fresh manual')]: TIDY_NOW - 3 * 24 * 3600000 + 1,
    [key('Future manual')]: TIDY_NOW + 3600000,
  } })
  const seen = join(f.dir, 'progress-seen.json')
  writeFileSync(seen, record)
  const before = f.snapshot()
  const result = f.command()
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(f.snapshot(), before)
  const chat = f.command(['--chat'])
  assert.equal(chat.status, 0, chat.stderr)
  assert.ok(chat.stdout.includes(EN.canArchive(1)), chat.stdout)
  assert.deepEqual(f.snapshot(), before)
  assert.equal(readFileSync(seen, 'utf8'), record)
}))

test('--tidy counts each manual task by its own fingerprint with no project or a repeated title', () => tidyFixture(f => {
  writeFileSync(f.path, '### Outside project\n- [x] Outside step\n## Synthetic\n### Shared title\n- [x] Old step\n### Shared title\n- [x] Fresh step\n')
  const key = (project, title, step) => createHash('sha256').update(JSON.stringify([project, title, [['done', step]]])).digest('hex')
  const record = JSON.stringify({ seen: {
    [SWEEP_ARMED_KEY]: TIDY_NOW - 4 * 24 * 3600000,
    [key('', 'Outside project', 'Outside step')]: TIDY_NOW - 3 * 24 * 3600000,
    [key('Synthetic', 'Shared title', 'Old step')]: TIDY_NOW - 3 * 24 * 3600000,
    [key('Synthetic', 'Shared title', 'Fresh step')]: TIDY_NOW - 3 * 24 * 3600000 + 1,
  } })
  const seen = join(f.dir, 'progress-seen.json')
  writeFileSync(seen, record)
  const before = f.snapshot()
  const result = f.command()
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(f.snapshot(), before)
  const chat = f.command(['--chat'])
  assert.equal(chat.status, 0, chat.stderr)
  assert.ok(chat.stdout.includes(EN.canArchive(2)), chat.stdout)
  assert.deepEqual(f.snapshot(), before)
  assert.equal(readFileSync(seen, 'utf8'), record)
}))

test('--chat stays read-only when combined with --tidy and a missing board creates no files', () => tidyFixture(f => {
  writeFileSync(f.path, `## Synthetic\n${f.block('a1b2c311', 'Old done', 'done', 24)}`)
  const before = f.snapshot()
  const result = f.command(['--chat', '--tidy', '--serve', '--html'])
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(f.snapshot(), before)
  rmSync(f.path)
  const absent = f.snapshot()
  assert.equal(f.command().status, 0)
  assert.deepEqual(f.snapshot(), absent)
}))

const IDLE_NOW = Date.parse('2026-10-17T12:00:00Z')
const IDLE_FILE = `## demo
### Quiet plan
- [?] Publish, OK?
- [ ] Finish
<!-- auto session=b1c2d3e4 agent=codex state=ended updated=2026-10-08T12:00:00Z -->
### Quiet block
- [ ] Finish automatically
<!-- /auto session=b1c2d3e4 -->
`
const idleRecord = () => JSON.stringify({ seen: {
  [createHash('sha256').update(JSON.stringify(['demo', 'Quiet plan', [['waiting', 'Publish, OK?'], ['todo', 'Finish']]])).digest('hex')]: IDLE_NOW - 9 * 24 * 60 * 60 * 1000,
} })
const idleQuestions = () => {
  const scope = JSON.stringify(['demo', 'manual', 'Quiet plan'])
  const words = 'Publish, OK?'
  const incarnation = 'idle-fixture:1'
  const binding = createHash('sha256').update(JSON.stringify([scope, words, 1, 1, incarnation])).digest('hex')
  return JSON.stringify({ version: 1, next: 2, records: [{ id: `question:${binding}:1`, scope, words, occurrence: 1, copies: 1, isWaiting: true, isPresent: true, firstObserved: IDLE_NOW - 9 * 24 * 60 * 60 * 1000, incarnation }], legacy: {} })
}
const idleRun = (args, beside = { 'progress-seen.json': idleRecord(), 'progress-questions.json': idleQuestions() }) => chatRun(args, {
  file: () => IDLE_FILE,
  beside,
  change: script => `Date.now = () => ${IDLE_NOW}\n${script}`,
})

test('Mark read on reminder and older terminal shelves saves the exact identity in every language', () => {
  const text = `## demo\n<!-- auto session=a1b2c3d4 agent=codex state=waiting updated=2026-10-17T12:00:00Z -->\n### Release\n- [?] Publish, OK?\n<!-- /auto session=a1b2c3d4 -->\n`
  for (const lang of ['en', 'zh-TW', 'zh-CN']) for (const days of [4, 8]) {
    const scope = JSON.stringify(['demo', 'codex', 'a1b2c3d4'])
    const words = 'Publish, OK?', incarnation = 'aged-action:1'
    const binding = createHash('sha256').update(JSON.stringify([scope, words, 1, 1, incarnation])).digest('hex')
    const record = { id: `question:${binding}:1`, scope, words, occurrence: 1, copies: 1, isWaiting: true, isPresent: true, firstObserved: IDLE_NOW - days * 86400000, incarnation }
    const fixture = {
      file: () => text, lang,
      beside: { 'progress-questions.json': JSON.stringify({ version: 1, next: 2, records: [record], legacy: {} }) },
      change: script => `Date.now = () => ${IDLE_NOW}\n${script}`,
    }
    const ran = chatRun(['--keys', 'l h'], fixture)
    assert.equal(ran.status, 0, ran.stderr)
    assert.ok(ran.wrote.includes('progress-answered.json'), `${lang}/${days}: ${ran.stdout}`)
    assert.deepEqual(JSON.parse(ran.answered).answered, [record.id])
    assert.ok(!ran.modified.includes('progress.md'), ran.modified.join(','))
    const count = lang === 'en' ? '1 answered, hidden' : lang === 'zh-TW' ? '已回覆、隱藏的 1 項' : '已回复、隐藏的 1 项'
    assert.ok(ran.stdout.includes(count), ran.stdout)
    const restored = chatRun(['--keys', 'l h u'], fixture)
    assert.equal(restored.status, 0, restored.stderr)
    assert.deepEqual(JSON.parse(restored.answered).answered, [])
    assert.ok(restored.stdout.includes('Publish, OK?'), restored.stdout)
    assert.ok(!restored.modified.includes('progress.md'), restored.modified.join(','))
  }
})

test('the board script lists stopped tasks only with --all and names how many', () => {
  const fixture = {
    file: () => '## demo\n<!-- auto session=a1b2c3d4 agent=codex state=ended updated=2026-10-17T11:00:00Z -->\n### Stopped plan\n- [ ] Finish\n<!-- /auto session=a1b2c3d4 -->',
    change: script => `Date.now = () => ${IDLE_NOW}\n${script}`,
  }
  for (const args of [[], ['--all'], ['--keys', 'i'], ['--keys', 'i i'], ['--chat']]) {
    const ran = chatRun(args, fixture)
    assert.equal(ran.status, 0, ran.stderr)
    assert.ok(ran.stdout.includes('1 stopped'), ran.stdout)
    assert.ok(ran.stdout.includes('▸ 0 in progress'), ran.stdout)
    assert.equal(ran.stdout.includes('Stopped plan'), args.includes('--all') || args.includes('i'), ran.stdout)
    assert.deepEqual(ran.wrote, [])
    assert.deepEqual(ran.modified, [])
    assert.deepEqual(ran.served, [])
  }
})

test('the board script leaves idle tasks off the board, names how many, and lists them with --all', () => {
  const closed = idleRun([])
  assert.equal(closed.status, 0, closed.stderr)
  assert.ok(closed.stdout.includes('2 idle 7+ days'), closed.stdout)
  assert.ok(closed.stdout.includes('● 0 waiting') && closed.stdout.includes('▸ 0 in progress'), closed.stdout)
  // --print keeps the older-questions shelf open while idle rows stay folded.
  assert.ok(!closed.stdout.includes('Quiet block') && closed.stdout.includes('Publish, OK?'), closed.stdout)
  assert.deepEqual(closed.wrote, [])
  assert.deepEqual(closed.modified, [])
  const opened = idleRun(['--all'])
  assert.equal(opened.status, 0, opened.stderr)
  assert.ok(opened.stdout.includes('Quiet plan') && opened.stdout.includes('Quiet block'), opened.stdout)
  assert.ok(opened.stdout.includes('9 days ago') && opened.stdout.includes('Publish, OK?'), opened.stdout)
  assert.deepEqual(opened.wrote, [])
  assert.deepEqual(opened.modified, [])
  const keys = idleRun(['--keys', 'i'])
  assert.equal(keys.status, 0, keys.stderr)
  assert.ok(keys.stdout.includes('Quiet plan') && keys.stdout.includes('Quiet block'), keys.stdout)
  assert.ok(idleRun(['--keys', 'i i']).stdout.includes('2 idle 7+ days'))
  assert.ok(!idleRun(['--keys', 'i i']).stdout.includes('Quiet plan'))
  const broken = idleRun([], { 'progress-seen.json': '{' })
  assert.equal(broken.status, 0, broken.stderr)
  assert.ok(broken.stdout.includes('Quiet plan'), broken.stdout)
})

test('the CLI view ages manual completions from sidecar fingerprints without renewing old or unknown times', () => {
  const file = '## demo\n### Old completion\n- [x] Old step\n### Fresh completion\n- [x] Fresh step\n### Unknown completion\n- [x] Unknown step\n### Future completion\n- [x] Future step\n'
  const key = (title, step) => createHash('sha256').update(JSON.stringify(['demo', title, [['done', step]]])).digest('hex')
  const record = JSON.stringify({ seen: {
    [key('Old completion', 'Old step')]: IDLE_NOW - 2 * 86400000,
    [key('Fresh completion', 'Fresh step')]: IDLE_NOW - 10 * 60000,
    [key('Future completion', 'Future step')]: IDLE_NOW + 86400000,
  } })
  for (const held of [record, '{', JSON.stringify({ seen: {} })]) {
    const document = jsonRun({ file, beside: { 'progress-seen.json': held }, now: IDLE_NOW })
    const output = JSON.stringify(document.doneRecently)
    assert.ok(!/Unknown completion|Future completion|just now/.test(output), output)
    assert.equal(output.includes('Fresh completion'), held === record, output)
    assert.equal(output.includes('Old completion'), held === record, output)
  }
  // These surfaces currently omit recent completions; keep their existing output and
  // ensure chat never persists a new observation while constructing the shared view.
  for (const args of [[], ['--chat'], ['--keys', '']]) {
    const held = record
    const ran = chatRun(args, { file: () => file, beside: { 'progress-seen.json': held }, change: script => `Date.now = () => ${IDLE_NOW}\n${script}` })
    assert.equal(ran.status, 0, ran.stderr)
    assert.ok(!/Old completion|Unknown completion|Future completion|just now/.test(ran.stdout), ran.stdout)
    assert.deepEqual(ran.modified, [])
    if (args.includes('--chat')) {
      assert.deepEqual(ran.wrote, [])
      assert.deepEqual(ran.served, [])
    }
  }
})

test("the board script's --chat run reads the seen record and writes nothing", () => {
  for (const args of [['--chat'], ['--chat', '--all', '--watch', '--serve', '--html', '--keys', 'i x']]) {
    const ran = idleRun(args)
    assert.equal(ran.status, 0, ran.stderr)
    assert.ok(ran.stdout.includes('2 idle 7+ days'), ran.stdout)
    assert.ok(ran.stdout.includes('Older unanswered questions') && ran.stdout.includes('Publish, OK?'), ran.stdout)
    assert.deepEqual(ran.wrote, [])
    assert.deepEqual(ran.modified, [])
    assert.deepEqual(ran.served, [])
  }
  const fresh = idleRun(['--chat'], {})
  assert.equal(fresh.status, 0, fresh.stderr)
  assert.ok(fresh.stdout.includes('Publish, OK?'), fresh.stdout)
  assert.deepEqual(fresh.wrote, [])
  assert.deepEqual(fresh.modified, [])
})

test('default web and API refuse closed Codex and Grok sessions without starting a process', { timeout: 30_000 }, async () => {
  const board = await page()
  try {
    for (const agent of ['grok', 'codex']) {
      if (agent === 'codex') writeFileSync(board.path, readFileSync(board.path, 'utf8').replace('agent=grok', 'agent=codex'))
      const row = await board.rowOf('Pick the cache')
      assert.equal(row.send, 'open')
      assert.equal(row.hasCopyBox, true)
      assert.ok(row.resume?.includes(agent))
      const body = { key: row.key, type: 'send', text: 'Synthetic offline message', session: row.session, asked: row.question, fp: row.fp }
      assert.equal((await board.call('POST', '/api/act', { body })).status, 409)
      assert.equal((await board.call('POST', '/api/act', { body: { ...body, type: 'message', connection: 'forged', turn: 'session' } })).status, 409)
      assert.equal(existsSync(join(board.dir, 'grok-ran.json')), false)
    }
  } finally { await board.close() }
})

test('a closed session keeps resume-Send under --allow-resume when the hub is on by default', async () => {
  const board = await page('', {}, ['--allow-resume'])
  try {
    assert.ok((await board.call('GET', '/api/board')).json().messaging.enabled)
    const row = await board.rowOf('Pick the cache')
    assert.equal(row.send, 'send')
    assert.equal(row.hasCopyBox, false)
    const sent = await board.call('POST', '/api/act', { body: { key: row.key, type: 'send', text: 'Redis', session: row.session, asked: row.question, fp: row.fp } })
    assert.equal(sent.status, 202, sent.body)
    for (let tries = 0; tries < 50; tries++) {
      if ((await board.call('GET', '/api/board')).json().replies.length) break
      await new Promise(done => setTimeout(done, 100))
    }
    assert.ok(existsSync(join(board.dir, 'grok-ran.json')))
  } finally { await board.close() }
})

test('reopening a board replaces an explicit resume opt-in when that flag is removed', { timeout: 60_000 }, async () => {
  const board = serveIn()
  const urls = []
  try {
    for (const allow of [false, true, false]) {
      const url = board.urlOf(await board.serve(allow ? ['--allow-resume'] : []))
      assert.ok(url)
      if (urls.length) assert.notEqual(url, urls.at(-1))
      urls.push(url)
      const address = new URL(url)
      const ping = await fetchAt('127.0.0.1', Number(address.port), 'GET', '/api/ping', { 'x-board-token': address.searchParams.get('t') })
      assert.equal(ping.json().allowResume, allow)
    }
  } finally { await board.end(urls) }
})

test('a replaced server tells an open tab the board moved instead of dropping offline, and closes once notified', { timeout: 60_000 }, async () => {
  const board = serveIn()
  const urls = []
  try {
    // Started with Send to Codex off, so --codex-send below asks for a page with another setting (#318).
    const first = board.urlOf(await board.serve(['--no-codex-send']))
    assert.ok(first)
    urls.push(first)
    const firstAddress = new URL(first)
    const pageHeaders = { 'x-board-token': firstAddress.searchParams.get('t'), 'x-board-page': 'tab-1', 'x-board-visible': '1' }
    const polled = await fetchAt('127.0.0.1', Number(firstAddress.port), 'GET', '/api/board', pageHeaders)
    assert.equal(polled.status, 200)
    assert.ok(polled.json().model)

    const second = board.urlOf(await board.serve(['--codex-send']))
    assert.ok(second)
    assert.notEqual(second, first)
    urls.push(second)

    const moved = await fetchAt('127.0.0.1', Number(firstAddress.port), 'GET', '/api/board', pageHeaders)
    assert.equal(moved.status, 200)
    assert.deepEqual(moved.json(), { moved: true })

    // Once its open tab has been told `{ moved: true }`, the old server closes on its own.
    let closedOwn = false
    for (let tries = 0; tries < 30; tries++) {
      try {
        await fetchAt('127.0.0.1', Number(firstAddress.port), 'GET', '/api/ping', { 'x-board-token': firstAddress.searchParams.get('t') })
        await delay(50)
      } catch {
        closedOwn = true
        break
      }
    }
    assert.ok(closedOwn, 'replaced server closes once its open tab has been notified')

    const secondAddress = new URL(second)
    const ping = await fetchAt('127.0.0.1', Number(secondAddress.port), 'GET', '/api/ping', { 'x-board-token': secondAddress.searchParams.get('t') })
    assert.equal(ping.json().codexSend, true)

    // When `--port` explicitly reuses the running port, replacement closes immediately without holding that port even with an open tab.
    const secondHeaders = { 'x-board-token': secondAddress.searchParams.get('t'), 'x-board-page': 'tab-2', 'x-board-visible': '1' }
    const secondPoll = await fetchAt('127.0.0.1', Number(secondAddress.port), 'GET', '/api/board', secondHeaders)
    assert.equal(secondPoll.status, 200)
    assert.ok(secondPoll.json().model)
    const samePort = String(secondAddress.port)
    const third = board.urlOf(await board.serve(['--port', samePort, '--allow-resume']))
    assert.ok(third)
    assert.equal(new URL(third).port, samePort)
    urls.push(third)
  } finally { await board.end(urls) }
})

const redesignPage = () => run('en', ['--chat'], {}, FILE, `${BOARD_SCRIPT}\nprocess.stdout.write(servePage(STRINGS.en, 'synthetic'))\n`)
const themeScript = html => html.match(/<head>[\s\S]*?<script[^>]*>([\s\S]*?)<\/script>/)[1]
const themeDom = (html, storage = new Map(), isBlocked = false, jar = { value: '' }, system = 'light') => {
  const attributes = {}
  const classes = new Set()
  const root = {
    setAttribute: (name, value) => { attributes[name] = value },
    removeAttribute: name => { delete attributes[name] },
    classList: { add: name => classes.add(name), remove: name => classes.delete(name) },
  }
  const node = (tag, raw, flag) => {
    assert.match(raw, /data-local/)
    const attrs = { ...Object.fromEntries([...raw.matchAll(/([\w-]+)="([^"]*)"/g)].map(one => [one[1], one[2]])), [flag]: attrs0(raw, flag) }
    return { tag, focused: 0, getAttribute: name => attrs[name] ?? null, setAttribute: (name, value) => { attrs[name] = value }, focus() { this.focused += 1 } }
  }
  const attrs0 = (raw, flag) => (new RegExp(`${flag}="([^"]*)"`).exec(raw)?.[1] ?? '')
  // Settings includes the same three themes and progress-bar styles.
  const buttons = [...html.matchAll(/<button\b([^>]*data-settings-toggle[^>]*)>/g)].map(found => node('button', found[1], 'data-settings-toggle'))
  assert.equal(buttons.length, 1)
  const themes = [...html.matchAll(/<button\b([^>]*data-theme-set[^>]*)>/g)].map(found => node('button', found[1], 'data-theme-set'))
  assert.deepEqual(themes.map(item => item.getAttribute('data-theme-set')), ['light', 'dark', 'system'])
  const styles = [...html.matchAll(/<button\b([^>]*data-bar-set[^>]*)>/g)].map(found => node('button', found[1], 'data-bar-set'))
  assert.deepEqual(styles.map(item => item.getAttribute('data-bar-set')), ['ink', 'blue', 'green'])
  const select = selector => selector === '[data-settings-toggle]' ? buttons : selector === '[data-theme-set]' ? themes : []
  const events = {}
  let finish
  runInNewContext(themeScript(html), {
    document: {
      documentElement: root, querySelectorAll: select, addEventListener: (name, run) => { events[name] = run },
      get cookie() { return jar.value },
      set cookie(line) {
        const pair = line.split(';')[0]
        const kept = jar.value.split('; ').filter(one => one !== '' && !one.startsWith(`${pair.split('=')[0]}=`))
        jar.value = [...kept, ...(/max-age=0\b/i.test(line) ? [] : [pair])].join('; ')
      },
    },
    localStorage: {
      getItem: key => { if (isBlocked) throw Error('blocked'); return storage.get(key) },
      setItem: (key, value) => { if (isBlocked) throw Error('blocked'); storage.set(key, value) },
      removeItem: key => { if (isBlocked) throw Error('blocked'); storage.delete(key) },
    },
    window: { matchMedia: () => ({ matches: system === 'dark', addEventListener: () => {} }) },
    setTimeout: run => { finish = run }, clearTimeout: () => {},
  }, { timeout: 1000 })
  events.DOMContentLoaded()
  return {
    attributes, classes, themes, styles, button: buttons[0],
    pick: theme => events.click({ target: themes.find(item => item.getAttribute('data-theme-set') === theme) }),
    finish: () => finish(),
  }
}

test('Settings offers light, dark and automatic themes, follows the system and remembers the browser choice', () => {
  const html = redesignPage()
  const storage = new Map()
  const jar = { value: '' }
  const dom = themeDom(html, storage, false, jar)
  assert.equal(dom.attributes['data-theme'], undefined)
  assert.equal(dom.button.getAttribute('aria-haspopup'), 'dialog')
  assert.deepEqual(dom.themes.map(item => item.getAttribute('aria-checked')), ['false', 'false', 'true'])
  assert.equal(themeDom(html, new Map(), false, { value: '' }, 'dark').button.getAttribute('data-now'), 'dark')
  dom.pick('dark')
  assert.equal(storage.get('agent-board.theme'), 'dark')
  assert.equal(dom.attributes['data-theme'], 'dark')
  assert.deepEqual(dom.themes.map(item => item.getAttribute('aria-checked')), ['false', 'true', 'false'])
  assert.ok(dom.classes.has('theming'))
  dom.finish()
  assert.ok(!dom.classes.has('theming'))
  assert.equal(themeDom(html, new Map(), false, jar).attributes['data-theme'], 'dark')
  const reload = themeDom(html, storage, false, jar)
  reload.pick('light')
  assert.equal(storage.get('agent-board.theme'), 'light')
  reload.pick('system')
  assert.equal(storage.has('agent-board.theme'), false)
  assert.equal(reload.attributes['data-theme'], undefined)
  assert.equal(themeDom(html, new Map(), false, jar).attributes['data-theme'], undefined)
  assert.match(html, /prefers-reduced-motion:reduce/)
})

test('the theme is applied before the page paints and survives blocked browser storage', () => {
  for (const html of [redesignPage()]) {
    const head = html.slice(html.indexOf('<head>'), html.indexOf('</head>'))
    assert.ok(head.indexOf('<script') < head.indexOf('<style'))
    assert.ok(!themeScript(html).includes('(function ()'))
    const dom = themeDom(html, new Map(), true)
    assert.equal(dom.attributes['data-theme'], undefined)
    dom.pick('dark')
    assert.equal(dom.attributes['data-theme'], 'dark')
    assert.equal(dom.button.getAttribute('data-now'), 'dark')
    assert.equal(themeDom(html, new Map([['agent-board.theme', 'unknown']])).attributes['data-theme'], undefined)
    assert.match(html, /:root:not\(\[data-theme="light"\]\)/)
    assert.match(html, /:root\[data-theme="dark"\]/)
  }
})

const redesignModel = () => {
  const row = (project, agent, title, due = '') => ({ key: title, project, agent, title, due, steps: [], total: 1, done: 0, status: 'Working', tone: 'accent', send: 'open' })
  const ask = (project, agent, text) => ({ key: text, project, agent, text, task: 'Plan', answers: [], kind: 'choose', chip: 'Choose', send: 'copy' })
  return {
    counts: { waiting: 2, active: 1, due: 1, today: 1 },
    asks: [ask('Alpha', 'codex', 'Alpha question'), ask('Beta', 'gemini', 'Beta question')],
    hidden: [], idle: [], stopped: [row('Beta', 'gemini', 'Stopped plan')],
    groups: [{ project: 'Alpha', rows: [row('Alpha', 'codex', 'Due plan', 'Tomorrow')] }],
    turns: [], recent: [{ project: 'Alpha', agent: 'codex', title: 'Finished plan', when: 'Today', questions: [] }],
  }
}
const descendants = root => [root, ...root.childNodes.flatMap(descendants)]
const visibleWords = root => root.hidden ? '' : root.text + root.childNodes.map(visibleWords).join('')

// Source regressions can run before the maintainer rebuilds the committed board bundle.
const sourcePage = async (lang = 'en', words = {}) => {
  const loader = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL?.startsWith(new URL('../hooks/', import.meta.url).href) && /^\.\.?\//.test(specifier) && !/\.[a-z]+$/i.test(specifier)) return nextResolve(`${specifier}.ts`, context)
      return nextResolve(specifier, context)
    },
  })
  try {
    const [{ servePage }, { STRINGS }] = await Promise.all([import('../hooks/serve.ts'), import('../hooks/strings.ts')])
    return servePage({ ...STRINGS[lang], ...words }, 'synthetic')
  } finally { loader.deregister() }
}

const sourceAgentMarks = async () => {
  const loader = registerHooks({ resolve(specifier, context, nextResolve) {
    if (context.parentURL?.startsWith(new URL('../hooks/', import.meta.url).href) && /^\.\.?\//.test(specifier) && !/\.[a-z]+$/i.test(specifier)) return nextResolve(`${specifier}.ts`, context)
    return nextResolve(specifier, context)
  } })
  try { return await import('../hooks/page-look.ts') } finally { loader.deregister() }
}

const cardsModel = (agent = 'codex') => {
  const ask = { key: 'ask', project: 'Demo', agent, task: 'Plan', text: 'Publish, OK?', note: 'A useful note', kind: 'confirm', chip: 'Confirm', answers: ['Yes', 'No'], canTick: false, canHide: true, command: 'echo demo', link: 'https://example.com', reopen: 'codex resume synthetic', send: 'none', fp: 'first' }
  const row = { key: 'row', project: 'Demo', agent, title: 'Working plan', status: 'Working', tone: 'accent', total: 1, done: 0, steps: [], next: 'Next step', canArchive: true, canConfirm: true, resume: 'codex resume synthetic', send: 'none', hasCopyBox: true, fp: 'first' }
  const retained = { key: 'retained', project: 'Demo', agent, task: 'Retained plan', text: 'Older question', note: '', context: '', when: '9 days ago' }
  return {
    counts: { waiting: 1, active: 1, due: 0, today: 0 }, asks: [ask],
    groups: [{ project: 'Demo', rows: [row] }],
    turns: [{ key: 'turn', project: 'Demo', agent, text: 'Inbox update', isQuestion: false }],
    older: [retained], reminder: [{ ...retained, key: 'reminder', text: 'Reminder question' }],
    hidden: [{ key: 'hidden', project: 'Demo', agent, task: 'Hidden plan', text: 'Hidden question' }],
    idle: [{ ...row, key: 'idle', title: 'Idle plan' }],
    stopped: [{ ...row, key: 'stopped', title: 'Stopped plan' }], recent: [],
  }
}
const cardWithKey = (dom, key) => {
  const card = pressWalk(dom.node('board')).find(node => node.getAttribute('data-card-key') === key)
  assert.ok(card, key)
  return card
}
// The article or the row around a card's body: where its agent's mark sits.
const cardRoot = card => {
  for (let node = card; node; node = node.parentNode) if (node.tag === 'article' || node.tag === 'li' && node.getAttribute('data-k') !== null) return node
  assert.fail('No article or row holds the card')
}
// A closed row, shelf, More panel or hidden line is inert: it is on the page but not on screen.
const isPageVisible = node => {
  for (let one = node; one; one = one.parentNode) if (one.inert === true) return false
  return true
}
// The actions of a card in page order: its answers, then what More holds; a row's buttons. Reveal buttons (More, Write your own, Cancel) are no actions.
const cardActionNodes = card => pressWalk(card).filter(node =>
  (node.tag === 'button' || node.tag === 'a') && node.getAttribute('data-nav') === null && ['answers', 'acts'].includes(node.parentNode?.className),
)
const cardMore = card => pressWalk(card).filter(node => node.tag === 'button' && node.className === 'q-toggle')

test('the page names each agent by its brand name on questions, older questions, the hidden shelf and the agent row', async () => {
  for (const lang of ['en', 'zh-TW', 'zh-CN']) {
    const html = await sourcePage(lang)
    for (const [agent, name] of Object.entries(EN.agentNames)) {
      const dom = await pageDom(html, cardsModel(agent))
      const markTitleOf = key => pressWalk(cardRoot(cardWithKey(dom, key))).find(node => node.className?.startsWith('ag '))?.getAttribute('title')
      assert.equal(markTitleOf('ask'), name)
      assert.equal(markTitleOf('retained'), name)
      assert.equal(markTitleOf('reminder'), name)
      assert.equal(pressWalk(cardWithKey(dom, 'hidden')).find(node => node.className?.startsWith('ag '))?.getAttribute('title'), name)
      assert.equal(pressWalk(cardWithKey(dom, 'hidden')).find(node => node.className === 'c-meta').childNodes.find(node => !String(node.className).includes('ag')).textContent, 'Demo › Hidden plan')
      const chip = dom.node('chips').childNodes.find(node => node.getAttribute('data-agent') === agent)
      assert.ok(chip, `${lang}: ${name}`)
      assert.ok(chip.getAttribute('title').startsWith(name), chip.getAttribute('title'))
      assert.ok(pressWalk(chip).find(node => node.className === 'c-name').textContent.startsWith(name))
      assert.equal(chip.getAttribute('aria-pressed'), 'false')
      chip.click()
      assert.equal(chip.getAttribute('aria-pressed'), 'true', `${lang}: ${name}`)
    }
  }
})

test('a Claude Code card says Claude Code, a hand-kept card shows a round check and its writing AI mark with no 你的待辦 group', async () => {
  const model = cardsModel('')
  model.asks.push({ ...model.asks[0], key: 'own-ask', project: 'Home', task: 'My checklist', text: 'Check the valve', agent: '', isOwn: true, canTick: true, tickFp: 'fp-own-ask', fileLine: 12, answers: [] })
  model.asks.push({ ...model.asks[0], key: 'own-codex-ask', project: 'reservoir-paper', task: 'Paper sync', text: 'Reconnect the board', agent: 'codex', isOwn: true, canTick: true, tickFp: 'fp-codex-ask', fileLine: 25, answers: [] })
  model.groups[0].rows.push({ ...model.groups[0].rows[0], key: 'own-row', title: 'My task', agent: '', isOwn: true })
  const dom = await pageDom(await sourcePage(), model)
  const markTitleOf = key => pressWalk(cardRoot(cardWithKey(dom, key))).find(node => node.className?.startsWith('ag '))?.getAttribute('title')
  assert.equal(markTitleOf('ask'), 'Claude Code')
  assert.equal(pressWalk(cardRoot(cardWithKey(dom, 'ask'))).some(node => node.className === 'who'), false)
  const ownCard = cardRoot(cardWithKey(dom, 'own-ask'))
  assert.ok(!ownCard.textContent.includes('Claude Code'))
  assert.ok(!ownCard.textContent.includes('Your own') && !ownCard.textContent.includes('你的待辦'))
  assert.equal(pressWalk(ownCard).filter(node => node.className === 'chk').length, 1)
  const codexOwnCard = cardRoot(cardWithKey(dom, 'own-codex-ask'))
  const codexCheck = pressWalk(codexOwnCard).find(node => node.className === 'chk')
  assert.ok(codexCheck)
  const codexBody = pressWalk(codexOwnCard).find(node => node.className === 'c-body')
  assert.equal(codexBody.childNodes[0].className, 'q-toggle')
  assert.equal(codexBody.childNodes[1].className, 'c-line2')
  assert.ok(pressWalk(codexBody.childNodes[1]).some(node => String(node.className).includes('ag-codex')))
  codexCheck.click()
  await dom.flush()
  assert.ok(dom.requests.some(req => req.body.type === 'tick' && req.body.key === 'own-codex-ask' && req.body.line === 25))
  // A row carries its agent's mark, and an anonymous hand-kept one the person's own.
  const rowMark = key => pressWalk(cardRoot(cardWithKey(dom, key))).find(node => node.className?.startsWith('ag ')).className
  assert.equal(rowMark('row'), 'ag ag-claude-code')
  assert.equal(rowMark('own-row'), 'ag ag-own')
  const rowText = key => cardRoot(cardWithKey(dom, key)).textContent
  assert.ok(!rowText('own-row').includes('Claude Code'))
  const chips = dom.node('chips').childNodes.map(node => [node.getAttribute('data-agent'), pressWalk(node).find(one => one.className === 'c-name').textContent])
  assert.ok(chips.some(([id, name]) => id === 'claude' && name.startsWith('Claude Code')), JSON.stringify(chips))
  assert.ok(!chips.some(([id]) => id === 'own'), JSON.stringify(chips))
  assert.ok(!dom.node('side-agents').childNodes.some(node => node.getAttribute('data-agent') === 'own'))
  const hiddenModel = cardsModel('')
  hiddenModel.hidden = [
    { key: 'hid-claude', project: 'demo', agent: '', task: 'Claude task', text: 'Hidden Claude question?' },
    { key: 'hid-own', project: 'Home', agent: '', isOwn: true, task: 'Own task', text: 'Hidden own item' },
  ]
  const hiddenDom = await pageDom(await sourcePage(), hiddenModel)
  const hiddenNodes = pressWalk(hiddenDom.node('board')).filter(node => node.className === 'hid')
  const hiddenLines = hiddenNodes.map(node => node.textContent)
  assert.ok(hiddenNodes.some(node => node.textContent.includes('Hidden Claude question?') && pressWalk(node).some(one => String(one.className).includes('ag-claude-code') && one.getAttribute('title') === 'Claude Code')), JSON.stringify(hiddenLines))
  assert.ok(hiddenNodes.some(node => node.textContent.includes('Hidden own item') && !node.textContent.includes('Claude Code') && !node.textContent.includes('Your own') && pressWalk(node).some(one => String(one.className).includes('ag-own'))), JSON.stringify(hiddenLines))
})

test('an agent without a brand name keeps its own name', async () => {
  const html = await sourcePage()
  // The page names an agent by its id, which the board writes in lower case.
  for (const agent of ['My-agent', 'constructor', 'toString']) {
    const shown = agent.toLowerCase()
    const dom = await pageDom(html, cardsModel(agent))
    const mark = pressWalk(cardRoot(cardWithKey(dom, 'ask'))).find(node => node.className === 'ag ag-other')
    assert.equal(mark.getAttribute('title'), shown)
    const chip = dom.node('chips').childNodes.find(node => node.getAttribute('data-agent') === shown)
    assert.ok(chip, shown)
    assert.ok(pressWalk(chip).find(node => node.className === 'c-name').textContent.startsWith(shown))
    assert.equal(mark.textContent, shown[0].toUpperCase())
  }
  const dom = await pageDom(html, cardsModel('CODEX'))
  assert.equal(pressWalk(cardRoot(cardWithKey(dom, 'ask'))).find(node => node.className?.startsWith('ag '))?.getAttribute('title'), 'Codex')
})

test("every card kind on the page carries its agent's mark", async () => {
  const dom = await pageDom(await sourcePage(), cardsModel())
  // Questions (open and older) and task rows (open, idle and stopped) carry the mark once.
  for (const key of ['ask', 'retained', 'reminder', 'row', 'idle', 'stopped']) {
    const root = cardRoot(cardWithKey(dom, key))
    assert.equal(pressWalk(root).filter(node => node.className === 'ag ag-codex').length, 1, key)
  }
  // A line on the hidden shelf carries its agent's mark and keeps its visible meta vendor-free.
  const hidden = cardWithKey(dom, 'hidden')
  assert.equal(pressWalk(hidden).filter(node => String(node.className).startsWith('ag ag-codex')).length, 1)
  assert.equal(pressWalk(hidden).find(node => node.className === 'c-meta').textContent.trim(), 'Demo › Hidden plan')
})

test('a question card puts choices before its copy button and the hide button last', async () => {
  const dom = await pageDom(await sourcePage(), cardsModel())
  const card = cardWithKey(dom, 'ask')
  // The answers come first; what More holds follows: the command, the link, the resume command, then Already answered, hide.
  assert.deepEqual(cardActionNodes(card).map(node => node.textContent), [EN.pgCopyChoice, EN.serveCopyCommand, EN.serveOpenLink, EN.serveCopyResume, EN.answeredHide])
  const answers = card.childNodes.flatMap(node => pressWalk(node)).find(node => node.className === 'answers')
  assert.deepEqual(answers.childNodes[0].childNodes.slice(0, 2).map(node => node.textContent), ['Yes', 'No'])
  assert.equal(answers.childNodes.at(-1).getAttribute('aria-label'), EN.pgCopyChoice)
  // The box for the person's own words comes after the answers, and the line after a copy last.
  const kinds = pressWalk(card).filter(one => ['answers', 'composer', 'state'].includes(one.className)).map(one => one.className)
  assert.deepEqual(kinds, ['answers', 'composer', 'state'])
  // A task row opens on its message box, then its buttons: the resume command, Archive and Confirm done.
  const row = cardWithKey(dom, 'row')
  assert.ok(row.childNodes.findIndex(node => node.className === 'composer') < row.childNodes.findIndex(node => node.className === 'acts'))
  assert.deepEqual(cardActionNodes(row).map(node => node.textContent), [EN.serveCopyResume, EN.serveArchive, EN.confirmDone])
})

test('a "#" followed by a number stays as written in card text, notes, folded steps, and current-step lines (#1836)', async () => {
  const stepText = '等 Alex 決定：W48#1–#4、W47#1 撤回、W47#2/#3'
  const base = cardsModel('codex')
  base.asks[0] = { ...base.asks[0], text: stepText, note: stepText, noteLine: stepText }
  base.groups[0].rows[0] = {
    ...base.groups[0].rows[0],
    at: Date.now(),
    next: stepText,
    steps: [{ text: stepText, note: '', status: 'todo', isCurrent: true, line: stepText }],
  }
  const model = viewed(base)
  model.view.working = model.view.all.open
  const dom = await pageDom(await sourcePage(), model)
  const askCard = cardWithKey(dom, 'ask')
  const question = pressWalk(askCard).find(node => node.className === 'q')
  const note = pressWalk(askCard).find(node => String(node.className).includes('note'))
  assert.equal(question.textContent, stepText)
  assert.ok(note.textContent.includes(stepText), note.textContent)
  const row = cardRoot(cardWithKey(dom, 'row'))
  const stepNode = pressWalk(row).find(node => String(node.className).includes('steps'))
  const metaNode = pressWalk(row).find(node => String(node.className).includes('r-meta'))
  assert.ok(stepNode.textContent.includes(stepText), stepNode.textContent)
  assert.ok(metaNode.textContent.includes(stepText), metaNode.textContent)
})

test('each choice button and each listed native option shows its choice as it is sent, so two choices never read the same (#1629)', async () => {
  const answers = ['Fix #123', 'Fix #456', 'abcdef12']
  const model = cardsModel()
  model.asks[0] = { ...model.asks[0], answers }
  const dom = await pageDom(await sourcePage(), model)
  assert.deepEqual(pressWalk(cardWithKey(dom, 'ask')).filter(node => node.className === 'choice').map(node => node.textContent), answers)
  const native = cardsModel()
  native.asks[0] = { ...native.asks[0], answers: [], native: { options: answers, line: 'Answer it in its own window.' } }
  const listed = pressWalk(cardWithKey(await pageDom(await sourcePage(), native), 'ask')).find(node => node.className === 'native-options')
  assert.deepEqual(listed.childNodes.map(node => node.textContent), answers)
})

test('a card with more than three actions shows two choices plus Copy/Send and the rest when opened', async () => {
  const model = cardsModel()
  model.asks[0] = { ...model.asks[0], answers: ['Yes', 'No', 'Maybe'] }
  const dom = await pageDom(await sourcePage(), model)
  const card = cardWithKey(dom, 'ask')
  const actions = cardActionNodes(card)
  // Two choices + Copy choice show on line 2 (at most 3 controls); remaining choices, command, link, resume and hide wait behind the fold.
  assert.deepEqual(actions.filter(isPageVisible).map(node => node.textContent), [EN.pgCopyChoice])
  assert.deepEqual(pressWalk(card).filter(node => node.className === 'choice' && isPageVisible(node)).map(node => node.textContent), ['Yes', 'No'])
  const more = cardMore(card)
  assert.equal(more.length, 1)
  assert.equal(more[0].getAttribute('aria-expanded'), 'false')
  const panel = pressWalk(card).find(node => node.className?.split(' ').includes('card-fold'))
  assert.ok(panel)
  assert.deepEqual(actions.filter(node => !isPageVisible(node)).map(node => node.textContent), [EN.serveCopyCommand, EN.serveOpenLink, EN.serveCopyResume, EN.answeredHide])
  assert.ok(actions.filter(node => !isPageVisible(node)).every(node => pressWalk(panel).includes(node)))
  // A task row lists all its buttons and has no card toggle.
  assert.ok(cardMore(cardWithKey(dom, 'row')).length === 0)
  assert.ok(cardActionNodes(cardWithKey(dom, 'row')).length > 0)
})

test('a choose question selects one option and sends it only when its arrow is pressed', async () => {
  const model = cardsModel()
  model.asks[0] = { ...model.asks[0], text: 'Choose a colour', answers: ['Blue', 'Green', 'Red', 'Gold'], send: 'send', session: 'synthetic-session' }
  let release
  const dom = await pageDom(await sourcePage(), model, { post: () => new Promise(done => { release = () => done({ ok: true, json: async () => ({ ok: true }) }) }) })
  const card = () => cardWithKey(dom, 'ask')
  const choices = () => pressWalk(card()).filter(node => node.className === 'choice')
  const send = () => pressWalk(card()).find(node => node.className === 'answer-send')
  assert.deepEqual(choices().map(node => node.textContent), ['Blue', 'Green', 'Red', 'Gold'])
  assert.ok(choices().every(node => node.getAttribute('aria-pressed') === 'false'))
  assert.equal(send().getAttribute('aria-label'), EN.pgSendChoice)
  assert.equal(send().textContent, '↑')
  assert.equal(send().disabled, true)
  send().click()
  assert.deepEqual(dom.requests, [])
  choices()[0].focus()
  dom.key({ key: ' ' })
  assert.deepEqual(choices().map(node => node.getAttribute('aria-pressed')), ['true', 'false', 'false', 'false'])
  assert.equal(send().disabled, false)
  assert.deepEqual(dom.requests, [])
  cardMore(card())[0].click()
  choices()[3].focus()
  dom.key({ key: 'Enter' })
  assert.deepEqual(choices().map(node => node.getAttribute('aria-pressed')), ['false', 'false', 'false', 'true'])
  await dom.redraw(model)
  assert.deepEqual(choices().map(node => node.getAttribute('aria-pressed')), ['false', 'false', 'false', 'true'])
  const changed = { ...model, asks: [{ ...model.asks[0], fp: 'changed' }] }
  await dom.redraw(changed)
  assert.ok(choices().every(node => node.getAttribute('aria-pressed') === 'false'))
  assert.equal(send().disabled, true)
  selectAnswer(card(), 'Gold').click()
  await dom.flush()
  assert.deepEqual(dom.requests.map(request => [request.body.type, request.body.text]), [['send', 'Gold']])
  assert.equal(send().disabled, true)
  choices()[0].click()
  send().click()
  assert.deepEqual(dom.requests.map(request => request.body.text), ['Gold'])
  release()
  await dom.settle()
})

test('a question already sending disables every choice and its send arrow', async () => {
  for (const mode of ['send', 'connected', 'mailbox']) {
    const model = cardsModel()
    model.asks[0] = { ...model.asks[0], answers: ['One', 'Two', 'Three', 'Four'], send: mode, isSending: true }
    const dom = await pageDom(await sourcePage(), model)
    const controls = pressWalk(cardWithKey(dom, 'ask'))
    assert.ok(controls.filter(node => node.className === 'choice').every(node => node.disabled), mode)
    assert.equal(controls.find(node => node.className === 'answer-send').disabled, true, mode)
  }
})

test('a card with nothing behind More shows no More button', async () => {
  const html = await sourcePage()
  for (const canHide of [false, true]) {
    const model = cardsModel()
    model.asks[0] = { ...model.asks[0], command: null, reopen: null, link: null, canHide }
    model.groups[0].rows[0] = { ...model.groups[0].rows[0], resume: null, canConfirm: canHide }
    const dom = await pageDom(html, model)
    const card = cardWithKey(dom, 'ask')
    assert.deepEqual(pressWalk(card).filter(node => node.className === 'choice' && isPageVisible(node)).map(node => node.textContent), ['Yes', 'No'])
    assert.deepEqual(cardActionNodes(card).filter(isPageVisible).map(node => node.textContent), [EN.pgCopyChoice])
    assert.equal(cardMore(card).length, 1)
    assert.equal(cardActionNodes(card).length, canHide ? 2 : 1)
    const row = cardWithKey(dom, 'row')
    assert.equal(cardActionNodes(row).length, canHide ? 2 : 1)
    assert.ok(cardActionNodes(row).every(isPageVisible) || !isPageVisible(row))
    assert.equal(cardMore(row).length, 0)
  }
})

test('a question with four answers shows two choices and Copy/Send when folded, and reveals the rest on open', async () => {
  const model = cardsModel()
  model.asks[0] = { ...model.asks[0], kind: 'choose', answers: ['A', 'B', 'C', 'D'] }
  const dom = await pageDom(await sourcePage(), model)
  const card = cardWithKey(dom, 'ask')
  const visibleChoices = () => pressWalk(card).filter(node => node.className === 'choice' && isPageVisible(node)).map(node => node.textContent)
  assert.deepEqual(visibleChoices(), ['A', 'B'])
  assert.deepEqual(cardActionNodes(card).filter(isPageVisible).map(node => node.textContent), [EN.pgCopyChoice])
  const more = cardMore(card)[0]
  assert.ok(more)
  more.click()
  assert.equal(more.getAttribute('aria-expanded'), 'true')
  assert.deepEqual(visibleChoices(), ['A', 'B', 'C', 'D'])
  assert.deepEqual(cardActionNodes(card).filter(isPageVisible).map(node => node.textContent), [EN.pgCopyChoice, EN.serveCopyCommand, EN.serveOpenLink, EN.serveCopyResume, EN.answeredHide])
})

test('overflow choices and Write your own hide in write and copied modes while detail actions stay visible', async () => {
  const model = cardsModel()
  model.asks[0] = { ...model.asks[0], kind: 'choose', answers: ['A', 'B', 'C', 'D'] }
  const dom = await pageDom(await sourcePage(), model, { copyAllowed: true })
  const card = cardWithKey(dom, 'ask')
  const visibleChoices = () => pressWalk(card).filter(node => node.className === 'choice' && isPageVisible(node)).map(node => node.textContent)
  const visibleButton = label => pressWalk(card).find(node => node.tag === 'button' && node.textContent === label && isPageVisible(node))
  const visibleActions = () => cardActionNodes(card).filter(isPageVisible).map(node => node.textContent)
  cardMore(card)[0].click()
  assert.deepEqual(visibleChoices(), ['A', 'B', 'C', 'D'])
  const writeBtn = visibleButton(EN.pgWriteOwn)
  assert.ok(writeBtn)
  writeBtn.click()
  assert.deepEqual(visibleChoices(), [])
  assert.equal(visibleButton(EN.pgWriteOwn), undefined)
  assert.deepEqual(visibleActions(), [EN.serveCopyCommand, EN.serveOpenLink, EN.serveCopyResume, EN.answeredHide])
  const cancelBtn = visibleButton(EN.pgCancel)
  assert.ok(cancelBtn)
  cancelBtn.click()
  assert.deepEqual(visibleChoices(), ['A', 'B', 'C', 'D'])
  assert.ok(visibleButton(EN.pgWriteOwn))
  pressWalk(card).find(node => node.className === 'choice' && node.textContent === 'A').click()
  visibleButton(EN.pgCopyChoice).click()
  await dom.flush()
  assert.deepEqual(visibleChoices(), [])
  assert.equal(visibleButton(EN.pgWriteOwn), undefined)
  assert.deepEqual(visibleActions(), [EN.serveCopyCommand, EN.serveOpenLink, EN.serveCopyResume])
  assert.ok(visibleButton(EN.answeredHide))
})

test('retained question does not borrow steps from another agent or session with the same project and task', async () => {
  const runtime = await sourceBoard()
  const now = Date.now()
  const progress = [
    '## shared-repo',
    '<!-- auto session=s-live-codex agent=codex state=working updated=' + new Date(now).toISOString() + ' -->',
    '### Deploy API',
    '- [~] Codex wrong plan step',
    '<!-- /auto session=s-live-codex -->',
    '',
    '## shared-repo',
    '<!-- auto session=s-other agent=claude state=working updated=' + new Date(now).toISOString() + ' -->',
    '### Deploy API',
    '- [~] Other session wrong plan step',
    '<!-- /auto session=s-other -->',
  ].join('\n')
  const view = runtime.buildView(runtime.parseProgress(progress), [], null, now, 0, {}, EN)
  const makeRetained = (id, agent, nativeSession) => ({
    key: `retained::${id}`,
    questionId: id,
    dir: null,
    ageStage: 'fresh',
    project: 'shared-repo',
    task: 'Deploy API',
    context: '',
    text: `Retained ${id}?`,
    note: '',
    when: '2 min ago',
    at: now - 120_000,
    kind: 'confirm',
    answers: ['Yes', 'No'],
    command: '',
    link: '',
    where: 'other',
    agent,
    ...(nativeSession === undefined ? {} : { nativeSession }),
    session: '',
    sessionId: null,
    resumeVia: null,
    reopen: null,
    hideKey: id,
    canHide: true,
    step: null,
    target: null,
  })
  view.waiting.push(makeRetained('q1', '', 's-old'), makeRetained('q2', 'codex', undefined))
  const model = runtime.serveModel(view, [], EN, new Set(), false, undefined, false, { now, repoOf: () => null, versions: { board: '0.26.0', package: null } })
  const ask1 = model.asks.find(one => one.questionId === 'q1')
  const ask2 = model.asks.find(one => one.questionId === 'q2')
  assert.ok(ask1 && ask2)
  assert.equal(ask1.steps, undefined)
  assert.equal(ask2.steps, undefined)
})

test('More opens and closes by keyboard and keeps its state across a refresh', async () => {
  const model = cardsModel()
  model.asks.push({ ...model.asks[0], key: 'ask2', text: 'Ship it, OK?' })
  const html = await sourcePage()
  const dom = await pageDom(html, model, { copyAllowed: true })
  const moreFor = key => cardMore(cardWithKey(dom, key))[0]
  const panelFor = key => pressWalk(cardWithKey(dom, key)).find(node => node.className?.split(' ').includes('card-fold'))
  // Open: the card says so, and what it holds is no longer inert.
  const isOpen = key => cardRoot(cardWithKey(dom, key)).className.split(' ').includes('open') && isPageVisible(panelFor(key).childNodes[0])
  let more = moreFor('ask')
  assert.equal(more.type, 'button')
  assert.notEqual(more.getAttribute('data-local'), null)
  assert.equal(isOpen('ask'), false)
  more.focus()
  dom.key({ key: 'Enter' })
  assert.equal(more.getAttribute('aria-expanded'), 'true')
  assert.equal(isOpen('ask'), true)
  dom.key({ key: ' ' })
  assert.equal(more.getAttribute('aria-expanded'), 'false')
  assert.equal(isOpen('ask'), false)
  more.click()
  moreFor('ask2').click()
  // Escape closes the card fold the focus is in and sends the focus back to its toggle button.
  pressWalk(panelFor('ask')).find(node => node.tag === 'button').focus()
  dom.key({ key: 'Escape' })
  assert.equal(dom.active(), more)
  assert.equal(more.getAttribute('aria-expanded'), 'false')
  assert.equal(moreFor('ask2').getAttribute('aria-expanded'), 'true')
  // A reply being typed elsewhere keeps the open folds; with no focus anywhere, Escape closes them.
  pressWalk(panelFor('ask2')).find(node => node.tag === 'textarea').focus()
  dom.key({ key: 'Escape' })
  assert.equal(moreFor('ask2').getAttribute('aria-expanded'), 'true')
  dom.active().blur()
  dom.key({ key: 'Escape' })
  assert.equal(moreFor('ask2').getAttribute('aria-expanded'), 'false')
  more.click()
  await dom.redraw({ ...model, warning: 'Refresh' })
  more = moreFor('ask')
  assert.equal(more.getAttribute('aria-expanded'), 'true')
  assert.equal(isOpen('ask'), true)
  assert.equal(isOpen('ask2'), false)
  dom.buttons().find(node => pageCard(node).getAttribute('data-card-key') === 'ask' && node.textContent === EN.serveCopyCommand).click()
  await dom.flush()
  const result = pageCardResults(dom, 'ask').find(node => node.textContent === EN.copied)
  assert.ok(result)
  more.click()
  assert.equal(result.textContent, EN.copied)
  let isOffline = false
  const offline = await pageDom(html, model, { getBoard: async () => {
    if (isOffline) throw new Error('Synthetic offline')
    return { ok: true, json: async () => ({ model, now: 1 }) }
  } })
  const offlineCard = cardWithKey(offline, 'ask')
  const offlineMore = cardMore(offlineCard)[0]
  isOffline = true
  await offline.redraw(model)
  assert.ok(!offlineMore.disabled)
  assert.equal(cardActionNodes(offlineCard).find(node => node.textContent === EN.answeredHide).disabled, true)
  offlineMore.click()
  assert.equal(offlineMore.getAttribute('aria-expanded'), 'true')
})

test('official agent marks retain their source viewport on every board surface', async () => {
  const { agentMarkCss } = await sourceAgentMarks()
  const css = agentMarkCss()
  const page = await sourcePage()
  assert.doesNotMatch(page, /\b[\da-f]{8}\b|\b[\da-f]{40}\b|\b[\da-f]{64}\b|(?<![A-Za-z])[A-Za-z]:[\\/]|\/home\/|\/Users\//i, 'brand SVG encoding keeps the default-page privacy contract')
  const official = {
    antigravity: ['0 0 180 180', 'cbc9e89e57b6ec9d4a155a53e84b722edc8f4ffcf9e33f6765bbd04cbca77422'],
    'deepseek-harness': ['0 0 50 50', '112fe133fd1d80bc5c7a785426e1ba6838458b1d21d3d8db9421273150c41182'],
  }
  for (const icon of AGENT_ICONS) {
    assert.match(icon.tile, /^#[0-9A-Fa-f]{6}$/, `${icon.file} keeps the README tile color contract`)
    assert.ok(icon.paths?.length, `${icon.file} has a verified brand shape`)
    const rule = css.match(new RegExp(`\\.ag-${icon.file}\\{([^}]+)\\}`))?.[1]
    const encoded = rule?.match(/url\("data:image\/svg\+xml,([^"]+)"\)/)?.[1]
    assert.ok(encoded, icon.file)
    const svg = decodeURIComponent(encoded)
    assert.ok(svg.includes(`viewBox="${icon.viewBox ?? '0 0 24 24'}"`), icon.file)
    assert.ok(svg.includes(`fill="${icon.file === 'muse-code' ? 'rgb(0,130,251)' : 'white'}"`), icon.file)
    assert.equal(svg.includes('fill-rule="evenodd"'), !!icon.isEvenOdd, icon.file)
    const paths = [...svg.matchAll(/<path d="([^"]+)"\/>/g)].map(match => match[1].replace(/\s/g, ''))
    assert.deepEqual(paths, icon.paths.map(path => path.replace(/\s/g, '')), icon.file)
    assert.ok(page.includes(encoded), `served page: ${icon.file}`)
    assert.ok(BOARD_SCRIPT.includes(icon.paths[0]), `installed bundle: ${icon.file}`)
    if (icon.file === 'muse-code') {
      assert.equal(createHash('sha256').update(icon.paths[0]).digest('hex'), 'f8bffc5fd6188e1dbbc34e95fcef3e35c20450857252bc35c1a5af07f85b321f', 'Muse geometry matches its pinned library source')
      assert.equal(icon.ink, '#0082FB')
      assert.equal(icon.tile, '#FFFFFF')
      assert.ok(!css.includes('.ag-muse-code::before'))
      for (const prefix of ['', 'chip-']) {
        const image = readFileSync(new URL(`../docs/images/agents/${prefix}${icon.file}.svg`, import.meta.url), 'utf8')
        assert.ok(image.includes('fill="#0082FB"'))
        assert.ok(image.includes(`<path d="${icon.paths[0]}"/>`))
      }
      // The new dark covers show only agents with a live record, and Muse Code has none yet; the old
      // light covers keep its mark until they retire.
      for (const lang of ['en', 'zh-TW', 'zh-CN']) {
        const light = readFileSync(new URL(`../docs/images/cover-${lang}-light.svg`, import.meta.url), 'utf8')
        assert.ok(light.includes(`<path d="${icon.paths[0]}"/>`), `Muse cover parity: ${lang}/light`)
        assert.ok(light.includes('fill="#0082FB"'), `Muse cover ink: ${lang}/light`)
        const dark = readFileSync(new URL(`../docs/images/cover-${lang}-dark.svg`, import.meta.url), 'utf8')
        assert.ok(!dark.includes(`<path d="${icon.paths[0]}"/>`), `Muse is off the dark cover until it has a live record: ${lang}`)
      }
    } else assert.equal(icon.ink, undefined, 'existing marks retain their white foreground')
    if (official[icon.file]) {
      const [viewBox, hash] = official[icon.file]
      assert.equal(icon.viewBox, viewBox)
      assert.equal(createHash('sha256').update(icon.paths[0]).digest('hex'), hash, 'official path geometry is unchanged')
      for (const prefix of ['', 'chip-']) {
        const image = readFileSync(new URL(`../docs/images/agents/${prefix}${icon.file}.svg`, import.meta.url), 'utf8')
        assert.ok(image.includes(`viewBox="${viewBox}"`), `preview viewport: ${prefix}${icon.file}`)
        assert.ok(image.includes(`<path d="${icon.paths[0]}"/>`), `preview geometry: ${prefix}${icon.file}`)
      }
    }
  }
})

test('agent aliases and fallback labels keep the correct identity without changing native acceptance', async () => {
  const { agentMark } = await sourceAgentMarks()
  assert.deepEqual(Object.fromEntries(AGENT_ICONS.map(icon => [icon.file, icon.isTested])), {
    'claude-code': true, codex: true, 'gemini-cli': true, cursor: false, opencode: true,
    'grok-build': true, 'hermes-agent': true, 'muse-code': false, antigravity: true,
    'deepseek-harness': false, openclaw: true,
  })
  for (const icon of AGENT_ICONS) {
    for (const alias of [icon.file, icon.file.split('-')[0], icon.name]) {
      assert.equal(agentMark(alias), `<span class="ag ag-${icon.file}" aria-hidden="true"></span>`, alias)
    }
  }
  assert.ok(agentMark('').includes('ag-claude-code'))
  assert.equal(agentMark('codex', true), '<span class="ag ag-own" aria-hidden="true"></span>')
  assert.equal(agentMark('constructor'), '<span class="ag ag-other" aria-hidden="true">C</span>')
  assert.equal(agentMark('<unknown>'), '<span class="ag ag-other" aria-hidden="true">&lt;</span>')
})

// ---- The state-first page: the icon row, the sidebar, filters, sent answers, motion and the fold.
// What the person can see: a block the page hides (class gone, or hidden) shows nothing.
const shownWords = root => (root.hidden || String(root.className ?? '').split(' ').includes('gone')) ? '' : root.text + root.childNodes.map(shownWords).join('')
const sideAgent = (dom, id) => dom.node('side-agents').querySelectorAll('[data-agent]').find(node => node.getAttribute('data-agent') === id)
const rowAgent = (dom, id) => dom.node('chips').querySelectorAll('[data-agent]').find(node => node.getAttribute('data-agent') === id)
const sideProject = (dom, name) => dom.node('side-projects').querySelectorAll('[data-project]').find(node => node.getAttribute('data-project') === name)
const projectCount = (dom, name) => sideProject(dom, name).childNodes[1].textContent
const badgeOf = node => node.childNodes.find(one => String(one.className ?? '').startsWith('badge'))
const markNames = node => descendants(node).filter(one => String(one.className ?? '').startsWith('ag ')).map(one => one.className)
const sectionWords = (dom, name) => shownWords(dom.node('board').childNodes.find(node => node.getAttribute('data-sec') === name))
// The rules of one media query, with the braces matched.
const mediaBlocks = (html, query) => {
  const blocks = []
  for (let at = html.indexOf(`@media ${query}{`); at >= 0; at = html.indexOf(`@media ${query}{`, at + 1)) {
    let depth = 0
    for (let end = at + query.length + 8; end < html.length; end += 1) {
      if (html[end] === '{') depth += 1
      if (html[end] === '}') depth -= 1
      if (depth < 0) { blocks.push(html.slice(at + query.length + 8, end)); break }
    }
  }
  return blocks
}
const cssRules = html => {
  const css = html.slice(html.indexOf('<style'), html.indexOf('</style>'))
  const rules = []
  const open = []
  let start = 0
  for (let at = 0; at < css.length; at += 1) {
    if (css[at] === '{') { open.push([css.slice(start, at).trim(), at + 1]); start = at + 1 }
    if (css[at] === '}') {
      const [selector, from] = open.pop() ?? ['', 0]
      const body = css.slice(from, at)
      if (!body.includes('{')) rules.push([selector, body])
      start = at + 1
    }
  }
  return rules
}

// One project (shared-fix-project) held by two agents and the person's own list, with a stopped task, and one other project.
const projectBoard = () => groupedPage([
  groupedBlock('49920001', 'codex', 'waiting', 'shared-fix-project', 'Choose the shared plan', ['- [?] Blue or green?', '- [?] Short or detailed?']),
  groupedBlock('49920002', 'codex', 'working', 'shared-fix-project', 'Continue the shared plan', ['- [~] Continue']),
  groupedBlock('49920003', 'cursor', 'working', 'shared-fix-project', 'Unblock the shared plan', ['- [!] Waiting for a review']),
  groupedBlock('49920004', 'codex', 'working', 'other-fix-project', 'Continue the other plan', ['- [~] Continue']),
  groupedBlock('49920005', 'codex', 'ended', 'shared-fix-project', 'Stopped shared plan', ['- [~] Last step'], 120),
  '## shared-fix-project\n### Hand-kept shared plan\n- [ ] Compare\n',
].join('\n'))

test("the page opens on Needs you, then Working now, then projects, with each card's agent mark", async () => {
  const { board, model, html } = await groupedPage(`${groupedSource()}\n## manual-project\n### Review the hand-kept plan\n- [ ] Compare the options\n`)
  try {
    // The page opens on the Overview, and the board holds the sections in this order.
    assert.match(html, /id="shell" data-view="all"/)
    const dom = await pageDom(html, model)
    // (Other work and the Stopped list under it are both the projects' section.)
    assert.deepEqual([...new Set(dom.node('board').childNodes.map(node => node.getAttribute('data-sec')))], ['needs', 'working', 'others', 'done'])
    const words = shownWords(dom.node('board'))
    assert.ok(words.indexOf(EN.pgNeeds) >= 0 && words.indexOf(EN.pgNeeds) < words.indexOf(EN.pgWorking), words)
    assert.ok(words.indexOf(EN.pgWorking) < words.indexOf(EN.pgOthers), words)
    // Every question card carries its own agent's mark.
    const cards = dom.node('needs').querySelectorAll('[data-ref-key]')
    assert.equal(cards.length, model.view.needs.cards.length)
    assert.deepEqual(cards.map(card => markNames(card)[0]).sort(), ['ag ag-codex', 'ag ag-cursor', 'ag ag-gemini-cli'])
    // So does every task row, in Working now and in the projects.
    const rows = dom.node('board').querySelectorAll('[data-k]')
    assert.ok(rows.length > 0)
    for (const row of rows) assert.ok(markNames(row).length > 0, row.getAttribute('data-k'))
    // The old address parameter no longer picks a page: the markup has no agent picker and no paste box.
    assert.doesNotMatch(html, /id="picker"|id="paste"|data-pick=/)
  } finally { await board.close() }
})

test("the agent row shows each agent's counts and filters the page to that agent", async () => {
  const quietClaude = groupedBlock('47700300', 'claude', 'working', 'shared-repo', 'Claude open task', ['- [~] Working on it'], 10)
  const { board, model, html } = await groupedPage(`${groupedSource()}\n${quietClaude}`)
  try {
    const dom = await pageDom(html, model)
    assert.deepEqual(dom.node('chips').querySelectorAll('[data-agent]').map(node => node.getAttribute('data-agent')), ['codex', 'gemini', 'cursor', 'claude'])
    // Each icon names its agent, its interface(s), its state and how many questions wait; the badge carries the number.
    assert.equal(rowAgent(dom, 'codex').getAttribute('aria-label'), `${EN.agentNames.codex} · ${EN.pgInterfaceCli} · ${EN.pgTipWorking}: ${EN.pgTipNeedsOne}`)
    // Gemini wrote its waiting block 3 minutes ago, so it is open (not heard from: the reply test).
    assert.equal(rowAgent(dom, 'gemini').getAttribute('aria-label'), `${EN.agentNames.gemini} · ${EN.pgInterfaceCli} · ${EN.pgStateOpen}: ${EN.pgTipNeedsOne}`)
    assert.equal(badgeOf(rowAgent(dom, 'codex')).textContent, '1')
    assert.equal(dom.node('count-needs').textContent, String(model.view.needs.n))
    // Pressing Codex leaves its cards and rows and takes the other agents' away; the sidebar copy agrees.
    rowAgent(dom, 'codex').click()
    assert.equal(rowAgent(dom, 'codex').getAttribute('aria-pressed'), 'true')
    assert.equal(sideAgent(dom, 'codex').getAttribute('aria-pressed'), 'true')
    assert.equal(rowAgent(dom, 'gemini').getAttribute('aria-pressed'), 'false')
    const needs = shownWords(dom.node('needs'))
    assert.ok(needs.includes('Blue or green?') && !needs.includes('Short or detailed?') && !needs.includes('Waiting for a fixture token'), needs)
    assert.equal(dom.node('count-needs').textContent, '1')
    assert.ok(!sectionWords(dom, 'working').includes('Unblock'), sectionWords(dom, 'working'))
    // An agent with nothing waiting says so; pressing the icon again shows every agent again.
    rowAgent(dom, 'claude').click()
    assert.ok(shownWords(dom.node('needs')).includes(EN.pgNoQuestionsElsewhere(EN.agentNames.claude, model.view.needs.n)), shownWords(dom.node('needs')))
    rowAgent(dom, 'claude').click()
    const all = shownWords(dom.node('needs'))
    assert.ok(all.includes('Blue or green?') && all.includes('Short or detailed?'), all)
    assert.equal(dom.node('count-needs').textContent, String(model.view.needs.n))
    assert.equal(rowAgent(dom, 'claude').getAttribute('aria-pressed'), 'false')
  } finally { await board.close() }
})

test('the JSON board keeps working, waiting, stopped, and recently done work in distinct ordered lists', () => {
  const file = [
    groupedBlock('48000001', 'codex', 'working', 'Synthetic project', 'Working plan', ['- [~] Continue'], 5),
    groupedBlock('48000002', 'codex', 'done', 'Synthetic project', 'Finished plan', ['- [x] Finished'], 180),
    '## Hand project\n### Hand-kept plan\n- [ ] Compare the options\n',
  ].join('\n')
  const document = jsonRun({ file, now: groupedNow })
  // A task an agent touched five minutes ago is under Working now and counted there, not listed again with the projects.
  assert.equal(document.counts.working, 1)
  assert.deepEqual(document.working.map(row => row.title), ['Working plan'])
  assert.ok(![...document.waiting, ...document.stopped, ...document.doneRecently].some(row => row.title === 'Working plan'))
  assert.deepEqual(document.waiting.map(row => row.title), ['Hand-kept plan'])
  assert.deepEqual(document.doneRecently.map(row => row.title), ['Finished plan'])
})

// #612: an agent that asks, and one that stopped 2 minutes ago, are not "nothing" on the page.
const quietAsking = () => groupedBlock('61200001', 'codex', 'waiting', 'demo-garden', 'Choose the seed mix', ['- [x] Compare', '- [?] Clover or rye?'], 1)
const quietStopped = () => groupedBlock('61200002', 'gemini', 'ended', 'demo-orchard', 'Prune the synthetic rows', ['- [x] Prune', '- [ ] Water'], 2)

test('Working now says an agent waits on you or just stopped, and that no agent did anything only when none moved', async () => {
  for (const [label, source, expected] of [
    ['asking', [quietAsking(), quietStopped()].join('\n'), EN.pgQuietAsking(1)],
    ['stopped', quietStopped(), EN.pgQuietStopped(EN.agentNames.gemini, 2)],
    ['none', quietStopped().replace(/updated=[^ ]+/, `updated=${new Date(groupedNow - 90 * 60_000).toISOString()}`), EN.pgNoWorking],
  ]) {
    const { board, model, html } = await groupedPage(source)
    try {
      const working = sectionWords(await pageDom(html, model), 'working')
      assert.ok(working.includes(expected), `${label}: ${working}`)
      if (label !== 'none') assert.ok(!working.includes(EN.pgNoWorking), `${label}: ${working}`)
    } finally { await board.close() }
  }
})

// Review of #1339 (codex_128, finding 10): with every question's answer on its way, Working now said that no agent did
// anything in 30 minutes although another agent had stopped two minutes ago.
test('Working now names the agent that just stopped when every question has its answer on the way', async () => {
  const { board, model, html } = await groupedPage([quietAsking(), quietStopped()].join('\n'))
  try {
    model.view.needs.handled = model.view.needs.cards.map(card => card.key)
    const working = sectionWords(await pageDom(html, model), 'working')
    assert.ok(working.includes(EN.pgQuietStopped(EN.agentNames.gemini, 2)), working)
    assert.ok(!working.includes(EN.pgNoWorking), working)
  } finally { await board.close() }
})

test('a working Codex session with no block of its own names its project once and does not say it waits', async () => {
  const lifecycle = state => groupedBlock('61200003', 'codex', state, 'demo-garden', 'Demo-Garden', [`- [ ] ${EN.codexLifecycle}`], 2)
  const { board, model, html } = await groupedPage(lifecycle('working'))
  try {
    const working = sectionWords(await pageDom(html, model), 'working')
    assert.equal(working.toLowerCase().split('demo-garden').length - 1, 1, working)
    assert.ok(!working.includes(EN.codexLifecycle), working)
  } finally { await board.close() }
  // Once it waits, the hook's words are true and the row says them, outside Working now (#1051).
  const waiting = await groupedPage(lifecycle('waiting'))
  try {
    const dom = await pageDom(waiting.html, waiting.model)
    assert.ok(!sectionWords(dom, 'working').includes(EN.codexLifecycle), sectionWords(dom, 'working'))
    assert.ok(sectionWords(dom, 'others').includes(EN.codexLifecycle), sectionWords(dom, 'others'))
  } finally { await waiting.board.close() }
})

// Review of #1670 (codex_501, P1 2): the row read ended, but the Agents list still said open, because its presence
// reads only a closed source and fell back to the recent activity.
test('the Agents list reads OpenCode as closed, not open, once the OpenCode process its row names has quit (#1595)', async () => {
  const { hostHashOf } = await import('../hooks/session-liveness.ts')
  const { hostname } = await import('node:os')
  const host = hostHashOf(process.platform, process.platform === 'win32' ? process.env.COMPUTERNAME ?? hostname() : process.env.HOSTNAME ?? hostname())
  assert.notEqual(host, null, 'this machine has a host hash')
  const quit = spawnSync(process.execPath, ['-e', ''], { windowsHide: true }).pid
  assert.throws(() => process.kill(quit, 0), error => error.code === 'ESRCH', `stand-in OpenCode ${quit} is unexpectedly alive`)
  const opencode = pid => groupedBlock('47700009', 'opencode', 'waiting', 'tools-repo', 'Pick the parser', ['- [?] Which parser?'], 2).replace(' -->\n###', ` agentpid=${pid} host=${host} -->\n###`)
  for (const [label, pid, expected] of [['open', process.pid, 'open'], ['quit', quit, 'offline']]) {
    const { board, model, html } = await groupedPage([groupedSource(), opencode(pid)].join('\n'))
    try {
      const dom = await pageDom(html, model, { width: 1280 })
      assert.equal(rowAgent(dom, 'opencode')?.getAttribute('data-presence'), expected, label)
      if (expected === 'offline') assert.ok(shownWords(rowAgent(dom, 'opencode')).includes(EN.pgOffline), shownWords(rowAgent(dom, 'opencode')))
    } finally { await board.close() }
  }
})

test('an agent not heard from for 30 minutes keeps its icon colours, and its state is a mark and a word in every language', async () => {
  // Gemini last wrote 45 minutes ago and nothing says its session ended; it still has a question.
  const geminiBlock = minutes => groupedBlock('47700002', 'gemini', 'waiting', 'docs-repo', 'Choose the short guide', ['- [?] Short or detailed?', '- [ ] Edit'], minutes)
  const { board, model, html } = await groupedPage(groupedSource().replace(geminiBlock(3), geminiBlock(45)))
  try {
    const dom = await pageDom(html, model, { width: 1280 })
    for (const node of [rowAgent(dom, 'gemini'), sideAgent(dom, 'gemini')]) {
      assert.equal(node.getAttribute('data-presence'), 'notseen')
      assert.equal(node.getAttribute('aria-label'), `${EN.agentNames.gemini} · ${EN.pgInterfaceCli} · ${EN.pgNotSeen}: ${EN.pgTipNeedsOne}`)
      assert.ok(shownWords(node).includes(EN.pgNotSeen), shownWords(node))
    }
    assert.equal(badgeOf(rowAgent(dom, 'gemini')).textContent, '1')
    // No rule of the page repaints an icon for its state, at any width or in any theme: only the mark moves.
    assert.doesNotMatch(html, /data-presence="[a-z]+"\] \.ag[,{]/)
    assert.match(html, /\.s-agent\[data-presence="notseen"\] \.ag::after\{/)
    assert.match(html, /\.chip\[data-presence="notseen"\]::after\{/)
  } finally { await board.close() }
  for (const table of [EN, ZH_TW, ZH_CN]) {
    assert.match(table.pgNotSeen, /30/)
    for (const word of [table.pgStateOpen, table.pgOffline, table.pgNotSeen, table.pgTipWorking]) assert.ok(word.length > 0)
    assert.equal(new Set([table.pgStateOpen, table.pgOffline, table.pgNotSeen, table.pgTipWorking]).size, 4)
  }
})

test('the agent list says closed for an agent whose sessions ended, with no question left', async () => {
  const model = redesignModel()
  model.stopped[0] = { ...model.stopped[0], isClosed: true }
  model.asks = []
  const dom = await pageDom(await sourcePage(), model, { width: 1280 })
  const gemini = sideAgent(dom, 'gemini')
  assert.equal(gemini.getAttribute('data-presence'), 'offline')
  assert.equal(gemini.getAttribute('aria-label'), `${EN.agentNames.gemini} · ${EN.pgInterfaceCli} · ${EN.pgOffline}: ${EN.pgChipEmpty}`)
  assert.ok(shownWords(gemini).includes(EN.pgOffline))
})

test('a reply button on an unconnected question says it copies and the card then says where to paste it', async () => {
  // Gemini last wrote 45 minutes ago, past the half hour that counts as open, and nothing says its session ended.
  const geminiBlock = minutes => groupedBlock('47700002', 'gemini', 'waiting', 'docs-repo', 'Choose the short guide', ['- [?] Short or detailed?', '- [ ] Edit'], minutes)
  const { board, model, html } = await groupedPage(groupedSource().replace(geminiBlock(3), geminiBlock(45)))
  try {
    const dom = await pageDom(html, model, { copyAllowed: true })
    assert.equal(rowAgent(dom, 'gemini').getAttribute('aria-label'), `${EN.agentNames.gemini} · ${EN.pgInterfaceCli} · ${EN.pgNotSeen}: ${EN.pgTipNeedsOne}`)
    const card = key => dom.node('needs').querySelectorAll('[data-ref-key]').find(one => shownWords(one).includes(key))
    // A question the board cannot send to has one Copy button for its choices.
    const labels = dom.buttons().map(button => button.getAttribute('aria-label'))
    assert.ok(labels.includes(EN.pgCopyChoice), labels.join())
    assert.ok(!labels.includes(EN.pgSendChoice), labels.join())
    // An agent that is open (Codex has working tasks) is told to paste into it; the answer is copied.
    selectAnswer(card('Blue or green?'), 'Blue').click()
    await dom.settle()
    assert.ok(dom.copies.includes('Blue'))
    assert.deepEqual(dom.requests, [])
    assert.ok(shownWords(card('Blue or green?')).includes(EN.pgPasteIn('Blue', EN.agentNames.codex)), shownWords(card('Blue or green?')))
    // An agent the board has not seen lately is told to paste once it is open again.
    selectAnswer(card('Short or detailed?'), 'Short').click()
    await dom.settle()
    assert.ok(shownWords(card('Short or detailed?')).includes(EN.pgPasteLater('Short', EN.agentNames.gemini)), shownWords(card('Short or detailed?')))
    // And the same lines in the other two languages.
    for (const words of [ZH_TW, ZH_CN]) {
      assert.notEqual(words.pgPasteIn('A', 'B'), EN.pgPasteIn('A', 'B'))
      assert.notEqual(words.pgPasteLater('A', 'B'), EN.pgPasteLater('A', 'B'))
    }
  } finally { await board.close() }
})

test('the page says the installed script is older and how to update it (#1304)', async () => {
  const runtime = await sourceBoard()
  const view = (words) => runtime.buildView([], [], null, groupedNow, 0, {}, words)
  const model = (words, versions, olderScript) => runtime.serveModel(view(words), [], words, new Set(), false, undefined, false, { now: groupedNow, repoOf: () => null, versions, unreadable: [], ...(olderScript === undefined ? {} : { olderScript }) })
  const command = 'npx @wenyuchiou/agent-board@9.9.9 setup'
  for (const words of [EN, ZH_TW, ZH_CN]) {
    const setup = model(words, { board: '1.2.3', package: '9.9.9' }, { update: 'setup', command })
    assert.equal(setup.health?.length, 1, JSON.stringify(setup.health))
    assert.equal(setup.health[0], words.serveOlderScriptSetup('1.2.3', '9.9.9', command))
    const plugin = model(words, { board: '1.2.3', package: '9.9.9' }, { update: 'plugin' })
    assert.equal(plugin.health?.length, 1, JSON.stringify(plugin.health))
    assert.equal(plugin.health[0], words.serveOlderScriptPlugin('1.2.3', '9.9.9'))
    // No package, the same version, or a newer script: the page shows nothing.
    for (const versions of [{ board: '1.2.3', package: null }, { board: '1.2.3', package: '1.2.3' }, { board: '9.9.9', package: '1.2.3' }]) {
      assert.equal(model(words, versions, { update: 'setup', command }).health, undefined)
    }
    // A newer package with no update instruction: nothing to say.
    assert.equal(model(words, { board: '1.2.3', package: '9.9.9' }).health, undefined)
  }
})

test('the page on the local network gets update advice without the data folder (#1304)', async () => {
  const runtime = await sourceBoard()
  const view = (words) => runtime.buildView([], [], null, groupedNow, 0, {}, words)
  const model = (words, isLan, olderScript) => runtime.serveModel(view(words), [], words, new Set(), isLan, undefined, false, { now: groupedNow, repoOf: () => null, versions: { board: '1.2.3', package: '9.9.9' }, unreadable: [], olderScript })
  for (const words of [EN, ZH_TW, ZH_CN]) {
    // A custom data folder, bare, quoted, or holding a `$`, a backtick or a double quote: the
    // phone's page keeps the advice the board script built without the folder, and no path
    // survives in it, whatever the folder holds.
    for (const [command, lanCommand] of [
      ['npx @wenyuchiou/agent-board@9.9.9 setup --agent codex --data-dir /home/person/custom-data', 'npx @wenyuchiou/agent-board@9.9.9 setup --agent codex'],
      ['npx @wenyuchiou/agent-board@9.9.9 setup --data-dir "/home/person/my data"', 'npx @wenyuchiou/agent-board@9.9.9 setup'],
      ["npx @wenyuchiou/agent-board@9.9.9 setup --agent codex --data-dir '/home/person/data$cache'", 'npx @wenyuchiou/agent-board@9.9.9 setup --agent codex'],
      ["npx @wenyuchiou/agent-board@9.9.9 setup --agent codex --data-dir '/home/person/data`x`'", 'npx @wenyuchiou/agent-board@9.9.9 setup --agent codex'],
      ["npx @wenyuchiou/agent-board@9.9.9 setup --data-dir '/home/person/board\"private\"/sensitive-project'", 'npx @wenyuchiou/agent-board@9.9.9 setup'],
      ["npx @wenyuchiou/agent-board@9.9.9 setup --data-dir '/home/person/data$cache more'", 'npx @wenyuchiou/agent-board@9.9.9 setup'],
    ]) {
      const lan = model(words, true, { update: 'setup', command, lanCommand })
      assert.equal(lan.health?.length, 1, JSON.stringify(lan.health))
      assert.equal(lan.health[0], words.serveOlderScriptSetup('1.2.3', '9.9.9', lanCommand))
      assert.equal(lan.health[0].includes('/home/person'), false, lan.health[0])
      // The computer's own page keeps the full command, so the person can run it as written.
      const local = model(words, false, { update: 'setup', command, lanCommand })
      assert.equal(local.health?.length, 1, JSON.stringify(local.health))
      assert.equal(local.health[0], words.serveOlderScriptSetup('1.2.3', '9.9.9', command))
    }
    // A plugin copy has no folder in its advice, so the phone's page is unchanged.
    const plugin = model(words, true, { update: 'plugin' })
    assert.equal(plugin.health?.length, 1, JSON.stringify(plugin.health))
    assert.equal(plugin.health[0], words.serveOlderScriptPlugin('1.2.3', '9.9.9'))
  }
})

test('the empty page lists the connected agents and how their work appears', async () => {
  const runtime = await sourceBoard()
  const options = { now: groupedNow, repoOf: () => null, versions: { board: '1.2.3', package: null } }
  for (const words of [EN, ZH_TW, ZH_CN]) {
    const empty = runtime.serveModel(runtime.buildView([], [], null, groupedNow, 0, {}, words), [], words, new Set(), false, undefined, false, options)
    const html = runtime.servePage(words, 'synthetic', false)
    // Nothing reported and nothing connected: the page names no agent and marks none connected.
    const fresh = await pageDom(html, empty)
    const drawn = fresh.node('board').textContent
    assert.ok(drawn.includes(words.pgReady), drawn)
    assert.deepEqual(markNames(fresh.node('board')), [])
    assert.ok(!drawn.includes(words.pgConnected), drawn)
    assert.ok(!drawn.includes(words.agentNames.claude) && !drawn.includes(words.agentNames.codex), drawn)
    // And how to start, in one line, and the command that connects the first agent (#256).
    assert.ok(drawn.includes(words.pgStartAny), drawn)
    assert.ok(drawn.includes(words.pgConnect), drawn)
    assert.equal(fresh.node('chips').childNodes.length, 0)
    // An agent that has a delivery connection joins the list, marked connected.
    const joined = await pageDom(html, empty, { messaging: { connections: [{ agent: 'gemini', id: 'gemini-1', session: 'synthetic' }], messages: [] } })
    await joined.settle()
    const listed = joined.node('board').textContent
    assert.equal(listed.split(words.pgConnected).length - 1, 1, listed)
    assert.ok(listed.includes(words.pgStartIn(words.agentNames.gemini)), listed)
    assert.ok(!listed.includes(words.pgStartAny), listed)
  }
})

test("the page's motion stops under reduced motion and every change still lands", async () => {
  const html = await sourcePage()
  // The style sheet ends every transition and animation, and the script moves nothing.
  assert.match(html, /@media \(prefers-reduced-motion:reduce\)\{\*,\*::before,\*::after\{transition:none!important;animation:none!important/)
  const model = redesignModel()
  for (const motion of ['reduce', 'full']) {
    const dom = await pageDom(html, model, { motion, width: 1280 })
    dom.node('view-needs').click()
    await dom.flush()
    // A view press fades the board in only when the person has not asked for less.
    assert.equal(String(dom.node('board').className ?? '').split(' ').includes('enter'), motion === 'full', motion)
    assert.equal(dom.node('shell').getAttribute('data-view'), 'needs')
    // A new question lands at once, and a closed one leaves; the counts follow.
    const next = redesignModel()
    next.asks.push({ ...next.asks[0], key: 'Gamma question', text: 'Gamma question', project: 'Gamma' })
    next.asks.shift()
    await dom.redraw(next)
    const needs = shownWords(dom.node('needs'))
    assert.ok(needs.includes('Gamma question') && needs.includes('Beta question') && !needs.includes('Alpha question'), `${motion}: ${needs}`)
    assert.equal(dom.node('count-needs').textContent, '2', motion)
    if (motion === 'reduce') assert.deepEqual(dom.delays.filter(delay => delay !== dom.pollMs), [], 'nothing waits for a transition')
  }
})

test('a block pressed in with Ctrl+V on the page is posted, and text that is not a block is never sent', async () => {
  const html = await sourcePage()
  assert.ok(!html.includes('<!-- auto'))
  const dom = await pageDom(html, redesignModel())
  assert.equal(dom.paste('not a block'), false)
  assert.equal(dom.requests.length, 0)
  assert.equal(dom.node('.pfoot').textContent, '')
  const text = relayFragment(ago(60_000))
  assert.equal(dom.paste(text), true)
  await dom.settle()
  assert.deepEqual(dom.requests, [{ path: '/api/paste', body: { text } }])
  const offline = await pageDom(html, redesignModel(), { getBoard: async () => { throw new Error('Synthetic offline') } })
  await offline.settle()
  assert.equal(offline.paste(text), false)
  assert.equal(offline.requests.length, 0)
})

test('Ctrl+V in a text field pastes there and imports nothing', async () => {
  const dom = await pageDom(await sourcePage(), redesignModel())
  for (const target of [{ tagName: 'INPUT' }, { tagName: 'TEXTAREA' }, { tagName: 'DIV', isContentEditable: true }]) {
    assert.equal(dom.paste(relayFragment(ago(60_000)), target), false)
  }
  await dom.settle()
  assert.equal(dom.requests.length, 0)
})

test('a block the parser would read is posted once while it is on its way, and not at all on a closed page', async () => {
  const html = await sourcePage()
  const text = relayFragment(ago(60_000)).replace('<!-- auto', '<!--auto')
  let release
  const dom = await pageDom(html, redesignModel(), { post: () => new Promise(done => { release = () => done({ ok: true, json: async () => ({ ok: true, note: 'Synthetic added' }) }) }) })
  dom.paste(text)
  dom.paste(text)
  await dom.flush()
  assert.deepEqual(dom.requests.map(request => request.body.text), [text])
  release()
  await dom.settle()
  assert.ok(dom.node('note').textContent.includes('Synthetic added'))
  // Done with the first, the page takes the next.
  dom.paste(text)
  await dom.flush()
  assert.equal(dom.requests.length, 2)
  release()
  await dom.settle()
  const closing = await pageDom(html, redesignModel(), { post: async () => ({ ok: true, json: async () => ({ ok: true }) }) })
  closing.node('close').click()
  await closing.settle()
  const before = closing.requests.length
  assert.equal(closing.paste(text), false)
  await closing.settle()
  assert.equal(closing.requests.length, before)
})

test('a different block pasted while one is on its way is posted after it, and a refusal stays in the note', async () => {
  const html = await sourcePage()
  const first = relayFragment(ago(60_000))
  const second = first.replaceAll('c0ffee12', 'decade34').replace('Draft the launch post', 'Check the launch list')
  const releases = []
  const dom = await pageDom(html, redesignModel(), { post: () => new Promise(done => { releases.push(done) }) })
  dom.paste(first)
  dom.paste(second)
  dom.paste(second)
  await dom.flush()
  assert.deepEqual(dom.requests.map(request => request.body.text), [first])
  releases[0]({ ok: false, json: async () => ({ note: 'Synthetic clock refused' }) })
  await dom.flush()
  assert.deepEqual(dom.requests.map(request => request.body.text), [first, second])
  releases[1]({ ok: true, json: async () => ({ ok: true, note: 'Synthetic added' }) })
  await dom.flush()
  assert.equal(dom.requests.length, 2)
  await dom.settle()
  assert.equal(dom.node('note').textContent, 'Synthetic clock refused Synthetic added')
  assert.equal(dom.node('note').className, 'alert')
  // That run is over: the next paste's result stands alone.
  dom.paste(first)
  await dom.flush()
  releases[2]({ ok: true, json: async () => ({ ok: true, note: 'Synthetic again' }) })
  await dom.settle()
  assert.equal(dom.node('note').textContent, 'Synthetic again')
  assert.equal(dom.node('note').className, 'done')
})

test('a refused block shows its reason, and one of unknown order asks before it replaces', async () => {
  const html = await sourcePage()
  const text = relayFragment(ago(60_000))
  const refused = await pageDom(html, redesignModel(), { post: async () => ({ ok: false, json: async () => ({ note: 'Synthetic clock refused' }) }) })
  refused.paste(text)
  await refused.settle()
  assert.ok(refused.node('note').textContent.includes('Synthetic clock refused'))
  for (const accept of [false, true]) {
    const questions = []
    const review = { token: 'synthetic-review', current: 'Synthetic current', incoming: 'Synthetic incoming' }
    const dom = await pageDom(html, redesignModel(), {
      confirm: question => { questions.push(question); return accept },
      post: async request => request.body.reviewToken
        ? { ok: true, json: async () => ({ ok: true, note: 'Synthetic replaced' }) }
        : { ok: false, json: async () => ({ review, note: 'Synthetic compare first' }) },
    })
    dom.paste(text)
    await dom.settle()
    assert.deepEqual(questions, [EN.pasteReview(review.current, review.incoming)])
    assert.deepEqual(dom.requests.map(request => request.body), [{ text }, ...(accept ? [{ text, reviewToken: review.token }] : [])])
    assert.ok(dom.node('note').textContent.includes(accept ? 'Synthetic replaced' : 'Synthetic compare first'))
  }
  const failed = await pageDom(html, redesignModel(), { post: async () => { throw new Error('Synthetic offline') } })
  failed.paste(text)
  await failed.settle()
  assert.ok(failed.node('note').textContent.includes(EN.pressFailed))
  assert.equal(failed.paste(text), false)
})

test("the page's LAN form offers neither Connect a web chat nor Import from clipboard", async () => {
  const { servePage } = await sourceBoard()
  const html = servePage(EN, 'synthetic', true)
  for (const id of ['connect-web-chat', 'import-clipboard', 'relay-prompt']) assert.ok(!html.includes(`id="${id}"`))
  const dom = await pageDom(html, redesignModel())
  const text = relayFragment(ago(60_000))
  assert.equal(dom.paste(text), true)
  await dom.settle()
  assert.deepEqual(dom.requests, [{ path: '/api/paste', body: { text } }])
})

test('a sent message shows sending, then the reply or a failure with Send again', async () => {
  const model = redesignModel()
  model.asks = [{ key: 'ask-send', project: 'Alpha', agent: 'codex', task: 'Plan', text: 'Ship it?', answers: ['Yes', 'No'], kind: 'confirm', chip: 'Confirm', send: 'send', session: 'synthetic-session', fp: 'f1', where: 'in Codex', canHide: true }]
  const html = await sourcePage()
  const card = dom => dom.node('needs').querySelectorAll('[data-ref-key]')[0]
  // The message is sent: the card says it is sending, then that it was sent; the next board brings the reply.
  let release
  const dom = await pageDom(html, model, { post: () => new Promise(done => { release = () => done({ ok: true, json: async () => ({ note: '' }) }) }) })
  selectAnswer(card(dom), 'Yes').click()
  await dom.flush()
  assert.deepEqual(dom.requests.map(request => request.body.text), ['Yes'])
  assert.equal(pageCardResults(dom, 'ask-send')[0].textContent, EN.serveSending(EN.agentNames.codex))
  release()
  await dom.settle()
  assert.ok(shownWords(card(dom)).includes(EN.pgSentTo(EN.agentNames.codex, 'Yes')), shownWords(card(dom)))
  const replied = redesignModel()
  replied.asks = [{ ...model.asks[0], receipt: { id: 'm1', status: 'acknowledged', reply: 'ACK m1 Shipped', shown: { state: 'read', line: EN.statusRead('Shipped'), tone: 'done' } } }]
  await dom.redraw(replied)
  assert.ok(shownWords(card(dom)).includes(EN.statusRead('Shipped')), shownWords(card(dom)))
  // A message the board refused: the line says so and the card offers Send again and Copy message.
  const refused = await pageDom(html, model, { post: async () => ({ ok: false, json: async () => ({ note: 'Synthetic refusal' }) }) })
  selectAnswer(card(refused), 'No').click()
  await refused.settle()
  const failure = pageCardResults(refused, 'ask-send').find(node => node.textContent.startsWith('Synthetic refusal'))
  assert.ok(failure, pageCardResults(refused, 'ask-send').map(node => node.textContent).join())
  const again = pressWalk(failure).filter(node => node.tag === 'button').map(node => node.textContent)
  assert.deepEqual(again, [EN.serveRetry, EN.serveCopyMessage])
  pressWalk(failure).find(node => node.textContent === EN.serveRetry).click()
  await refused.settle()
  assert.deepEqual(refused.requests.map(request => request.body.text), ['No', 'No'])
  // And a reply that arrives as a rejected receipt waits for the person again, with the same two buttons.
  const rejected = redesignModel()
  rejected.asks = [{ ...model.asks[0], receipt: { id: 'm2', status: 'rejected', reply: '', shown: { state: 'notDelivered', line: EN.statusNotDelivered(EN.statusWhyRefused), tone: 'alert' } } }]
  await refused.redraw(rejected)
  const line = descendants(card(refused)).find(node => node.className === 'receipt t-alert')
  assert.equal(line.textContent, EN.statusNotDelivered(EN.statusWhyRefused))
  assert.deepEqual(descendants(line.parentNode).filter(node => node.tag === 'button').map(node => node.textContent), [EN.serveRetry, EN.serveCopyMessage])
})

test('words sent again after a Claude message went nowhere are a new message, not the old one', async () => {
  const html = await sourcePage()
  const model = redesignModel()
  const ask = { ...model.asks[0], key: 'ask-claude', agent: 'claude', answers: ['Yes'], kind: 'confirm', session: 'synthetic-session', fp: 'f1', send: 'connected', delivery: { id: 'c1', turn: 'session', agent: 'claude' } }
  model.asks = [ask]
  const dom = await pageDom(html, model, { post: async () => ({ ok: true, json: async () => ({ ok: true }) }) })
  const answer = ask.answers[0]
  const press = () => selectAnswer(cardWithKey(dom, ask.key), answer).click()
  const ids = []
  for (const ending of [{ status: 'uncertain', error: 'DISMISSED' }, { status: 'uncertain', error: 'EXPIRED' }, { status: 'rejected', error: 'STOPPED' }, { status: 'acknowledged', error: '' }]) {
    await dom.redraw(model)
    press()
    await dom.settle()
    const { id } = dom.requests.at(-1).body
    ids.push(id)
    const ended = redesignModel()
    ended.asks = [{ ...ask, receipt: { id, reply: '', text: answer, when: '', ...ending } }]
    await dom.redraw(ended)
  }
  assert.equal(new Set(ids).size, 4, ids.join())
})

test("a Claude card draws the line the board sends, its buttons follow its message, and Take back and Dismiss end it", async () => {
  const html = await sourcePage()
  const model = redesignModel()
  const ask = { ...model.asks[0], key: 'ask-claude', agent: 'claude', send: 'connected', delivery: { id: 'c1', turn: 'session', agent: 'claude' }, session: 'session1' }
  // The board words the line (`shown`, from hooks/message-status.ts); the page only draws it and picks the buttons.
  const withReceipt = (receipt, shown) => { const next = redesignModel(); next.asks = [{ ...ask, receipt: { id: 'm1', reply: '', error: '', text: 'the words', when: '2 min ago', ...receipt, ...(shown === undefined ? {} : { shown }) } }]; return next }
  const delivered = { state: 'delivered', line: EN.statusDelivered('2 min ago'), tone: 'done' }
  const noAnswer = { state: 'unsure', line: EN.statusUnsure(EN.statusWhyNoAnswer), tone: 'alert' }
  const dom = await pageDom(html, withReceipt({ status: 'accepted' }, delivered), { post: async () => ({ ok: true, json: async () => ({ ok: true }) }) })
  const box = () => dom.node('needs').querySelectorAll('[data-ref-key]')[0]
  const receipt = () => descendants(box()).find(node => (node.className || '').split(' ').includes('receipt'))
  const buttons = () => descendants(receipt().parentNode).filter(node => node.tag === 'button').map(node => node.textContent)
  assert.equal(receipt().textContent, delivered.line)
  assert.deepEqual(buttons(), [EN.messageDismiss])
  await dom.redraw(withReceipt({ status: 'queued' }, { state: 'queued', line: EN.statusQueued(EN.statusWhenNow), tone: 'wait' }))
  assert.equal(receipt().textContent, EN.statusQueued(EN.statusWhenNow))
  assert.deepEqual(buttons(), [EN.messageTakeBack])
  descendants(receipt().parentNode).find(node => node.textContent === EN.messageTakeBack && node.tag === 'button').click()
  await dom.settle()
  assert.deepEqual(dom.requests.at(-1).body, { id: 'm1' })
  await dom.redraw(withReceipt({ status: 'uncertain', error: 'ACK_MISSING' }, noAnswer))
  assert.equal(receipt().textContent, noAnswer.line)
  assert.deepEqual(buttons(), [EN.serveCopyMessage, EN.messageDismiss])
  // A claim whose delivery never got going is not called delivered.
  await dom.redraw(withReceipt({ status: 'uncertain' }, noAnswer))
  assert.equal(receipt().textContent, noAnswer.line)
  // The hub has let go of an expired message: no Dismiss that could only fail. No attempt id stays
  // either, or the same words sent again would answer with this dead message.
  await dom.redraw(withReceipt({ status: 'uncertain', error: 'EXPIRED' }, { state: 'unsure', line: EN.statusUnsure(EN.statusWhyExpired), tone: 'alert' }))
  assert.deepEqual(buttons(), [EN.serveCopyMessage])
  const stopped = { state: 'notDelivered', line: EN.statusNotDelivered(EN.statusWhyStopped), tone: 'alert' }
  await dom.redraw(withReceipt({ status: 'rejected', error: 'STOPPED' }, stopped))
  assert.equal(receipt().textContent, stopped.line)
  assert.ok(buttons().includes(EN.serveCopyMessage))
  // The hub lets go of a finished message's words: with none to copy, no Copy button.
  await dom.redraw(withReceipt({ status: 'rejected', error: 'STOPPED', text: '' }, stopped))
  assert.ok(!buttons().includes(EN.serveCopyMessage))
  await dom.redraw(withReceipt({ status: 'acknowledged', reply: 'on it' }, { state: 'read', line: EN.statusRead('on it'), tone: 'done' }))
  assert.equal(receipt().textContent, EN.statusRead('on it'))
  await dom.redraw(withReceipt({ status: 'acknowledged' }, { state: 'read', line: EN.statusRead(''), tone: 'done' }))
  assert.equal(receipt().textContent, EN.statusRead(''))
  await dom.redraw(withReceipt({ status: 'uncertain', error: 'DISMISSED' }))
  assert.equal(receipt(), undefined)
  // With no line from the board the page draws none: it never words a line itself.
  await dom.redraw(withReceipt({ status: 'accepted' }))
  assert.equal(receipt(), undefined)
})

test('an OpenCode message that reads sent, not confirmed offers Copy, and the press copies its own words (#1366 review)', async () => {
  const html = await sourcePage()
  const model = redesignModel()
  const ask = { ...model.asks[0], key: 'ask-opencode', agent: 'opencode', send: 'connected', delivery: { id: 'o1', turn: 'session', agent: 'opencode' }, session: 'session1' }
  const shown = { state: 'unsure', line: EN.statusUnsure(EN.statusWhyUnconfirmed), tone: 'alert' }
  const withReceipt = receipt => { const next = redesignModel(); next.asks = [{ ...ask, receipt: { id: 'm1', reply: '', text: 'the words to copy', when: '', isMailbox: true, status: 'uncertain', error: 'UNCONFIRMED', shown, ...receipt } }]; return next }
  const dom = await pageDom(html, withReceipt({}), { copyAllowed: true })
  const box = () => dom.node('needs').querySelectorAll('[data-ref-key]')[0]
  const receipt = () => descendants(box()).find(node => (node.className || '').split(' ').includes('receipt'))
  const buttons = () => descendants(receipt().parentNode).filter(node => node.tag === 'button')
  assert.equal(receipt().textContent, shown.line)
  assert.deepEqual(buttons().map(node => node.textContent), [EN.serveCopyMessage])
  buttons()[0].click()
  await dom.settle()
  assert.deepEqual(dom.copies, ['the words to copy'], 'the press copied the message the person typed')
  // Its words are gone from the board (kept only a day): the line stays and there is nothing to copy.
  await dom.redraw(withReceipt({ text: '' }))
  assert.equal(receipt().textContent, shown.line)
  assert.ok(!buttons().some(node => node.textContent === EN.serveCopyMessage))
})

test('an agent with no open session shows as offline and its answers copy', async () => {
  const model = redesignModel()
  // Gemini has one question and one stopped task whose session ended; nothing of it is open.
  model.asks[1] = { ...model.asks[1], answers: ['Yes', 'No'], canHide: true }
  model.stopped[0] = { ...model.stopped[0], isClosed: true }
  const dom = await pageDom(await sourcePage(), model, { width: 1280 })
  for (const node of [rowAgent(dom, 'gemini'), sideAgent(dom, 'gemini')]) {
    assert.equal(node.getAttribute('data-presence'), 'offline')
    assert.ok(node.getAttribute('aria-label').startsWith(`${EN.agentNames.gemini} · ${EN.pgInterfaceCli} · ${EN.pgOffline}:`), node.getAttribute('aria-label'))
  }
  // Codex has a task open in its window, so it carries no such word.
  assert.equal(rowAgent(dom, 'codex').getAttribute('data-presence'), 'open')
  assert.equal(rowAgent(dom, 'codex').getAttribute('aria-label').includes(EN.pgOffline), false)
  // Its question offers Copy, never Send; the card then says to paste once it is open again.
  const labels = dom.buttons().map(button => button.getAttribute('aria-label'))
  assert.ok(labels.includes(EN.pgCopyChoice), labels.join())
  assert.ok(!labels.includes(EN.pgSendChoice), labels.join())
  const copying = await pageDom(await sourcePage(), model, { copyAllowed: true })
  const card = copying.node('needs').querySelectorAll('[data-ref-key]').find(one => shownWords(one).includes('Beta question'))
  selectAnswer(card, 'Yes').click()
  await copying.settle()
  assert.ok(copying.copies.includes('Yes'))
  assert.ok(shownWords(card).includes(EN.pgPasteLater('Yes', EN.agentNames.gemini)), shownWords(card))
  // An agent that reported just now has a session open, with no delivery connection too, whatever its older lines
  // say: a Codex turn that ended and waits on you is no closed session. Half an hour later the old lines count again.
  for (const [ago, presence] of [[60_000, 'open'], [31 * 60_000, 'offline']]) {
    const reported = viewed(model)
    reported.view.now = Date.UTC(2026, 9, 31, 12)
    reported.view.agents.find(one => one.agent === 'gemini').last = reported.view.now - ago
    const dom = await pageDom(await sourcePage(), reported, { width: 1280 })
    for (const node of [rowAgent(dom, 'gemini'), sideAgent(dom, 'gemini')]) {
      assert.equal(node.getAttribute('data-presence'), presence)
      assert.equal(node.getAttribute('aria-label').includes(EN.pgOffline), presence === 'offline', node.getAttribute('aria-label'))
    }
    assert.equal(shownWords(sideAgent(dom, 'gemini')).includes(EN.pgOffline), presence === 'offline')
  }
})

test('an agent whose only session ended in the last 30 minutes shows as offline', async () => {
  const model = viewed(redesignModel())
  model.view.now = Date.UTC(2026, 9, 31, 12)
  model.asks = []
  model.working = []
  model.stopped = [{
    key: 'row:gemini:1',
    agent: 'gemini',
    project: 'demo',
    title: 'Finished session',
    steps: ['- [x] Done'],
    at: model.view.now - 60_000,
    isClosed: true,
  }]
  const agent = model.view.agents.find(one => one.agent === 'gemini')
  if (agent) agent.last = model.view.now - 60_000
  const dom = await pageDom(await sourcePage(), model, { width: 1280 })
  for (const node of [rowAgent(dom, 'gemini'), sideAgent(dom, 'gemini')]) {
    assert.equal(node.getAttribute('data-presence'), 'offline')
    assert.ok(node.getAttribute('aria-label').includes(EN.pgOffline), node.getAttribute('aria-label'))
  }
})

const claudeChip = async (state, minutesAgo) => {
  const runtime = await sourceBoard()
  const at = new Date(groupedNow - minutesAgo * 60_000).toISOString()
  const source = `## Synthetic project\n<!-- auto session=aaaa1111 agent=claude state=${state} updated=${at} -->\n### Synthetic Claude task\n- [x] First step\n- [ ] Second step\n<!-- /auto session=aaaa1111 -->\n`
  const options = { now: groupedNow, repoOf: () => null, versions: { board: '1.2.3', package: null } }
  const model = runtime.serveModel(runtime.buildView(runtime.parseProgress(source), [], null, groupedNow, 0, {}, EN), [], EN, new Set(), false, undefined, false, options)
  const dom = await pageDom(runtime.servePage(EN, 'synthetic', false), model, { width: 1280 })
  return { model, chip: rowAgent(dom, 'claude'), side: sideAgent(dom, 'claude') }
}

test('a Claude Code block that recorded state=ended shows its chip as offline, the way a Codex chip does', async () => {
  for (const minutesAgo of [1, 45]) {
    const { model, chip, side } = await claudeChip('ended', minutesAgo)
    assert.ok([...model.stopped, ...model.idle, ...model.groups.flatMap(group => group.rows)].some(row => row.isClosed === true), JSON.stringify(model.stopped))
    for (const node of [chip, side]) {
      assert.equal(node.getAttribute('data-presence'), 'offline', `${minutesAgo} minutes after the end`)
      assert.ok(node.getAttribute('aria-label').includes(EN.pgOffline), node.getAttribute('aria-label'))
    }
    // The rendered chip says what an ended Codex chip says: the same word, from the same branch.
    assert.ok(shownWords(chip).includes(EN.pgOffline), shownWords(chip))
    assert.ok(shownWords(side).includes(EN.pgOffline), shownWords(side))
  }
})

test('a Claude Code block that is only quiet, for minutes or for hours, is not shown as offline', async () => {
  for (const minutesAgo of [45, 600, 800]) {
    const { model, chip, side } = await claudeChip('waiting', minutesAgo)
    assert.ok(![...model.stopped, ...model.idle, ...model.groups.flatMap(group => group.rows)].some(row => row.isClosed === true), `${minutesAgo} minutes`)
    for (const node of [chip, side]) {
      assert.notEqual(node.getAttribute('data-presence'), 'offline', `${minutesAgo} minutes`)
      assert.ok(!shownWords(node).includes(EN.pgOffline), shownWords(node))
    }
  }
})

test('a Claude Code block that wrote state=ended and then writes again shows open again', async () => {
  const ended = await claudeChip('ended', 5)
  assert.equal(ended.chip.getAttribute('data-presence'), 'offline')
  // The same block, written again by a later turn: it is no longer recorded as ended.
  const again = await claudeChip('working', 1)
  assert.equal(again.chip.getAttribute('data-presence'), 'open')
  assert.ok(!shownWords(again.chip).includes(EN.pgOffline), shownWords(again.chip))
})

test('a Claude Code block that is working keeps its chip open', async () => {
  const { chip, side } = await claudeChip('working', 1)
  for (const node of [chip, side]) assert.equal(node.getAttribute('data-presence'), 'open')
})

test('an agent with a recently finished task and no closed session shows as open', async () => {
  const base = redesignModel()
  base.asks = []
  base.working = []
  base.stopped = []
  base.groups = []
  base.recent = [{
    key: 'row:codex:1',
    agent: 'codex',
    project: 'api-gateway',
    title: 'Review routes',
    when: 'Just now',
    questions: [],
  }]
  const model = viewed(base)
  model.view.now = Date.UTC(2026, 9, 31, 12)
  const agent = model.view.agents.find(one => one.agent === 'codex')
  if (agent) agent.last = model.view.now - 60_000
  const dom = await pageDom(await sourcePage(), model, { width: 1280 })
  const node = rowAgent(dom, 'codex')
  assert.equal(node.getAttribute('data-presence'), 'open')
  assert.equal(node.getAttribute('aria-label'), `Codex · ${EN.pgInterfaceCli} · ${EN.pgStateOpen}: No work yet`)
})

test('no own tasks chip is shown when hand-kept to-dos exist, and AI-authored hand-kept questions count under that AI', async () => {
  const model = redesignModel()
  // A hand-kept task with open steps (isOwn: true)
  model.groups = [{
    project: 'compost-rota',
    rows: [
      { key: 'row:own:1', project: 'compost-rota', title: 'Turn the compost heap', steps: ['- [ ] Water the heap'], isOwn: true },
    ],
  }]
  const dom = await pageDom(await sourcePage(), model, { width: 1280 })
  assert.equal(rowAgent(dom, 'own'), undefined)
  assert.equal(sideAgent(dom, 'own'), undefined)

  // Multiple open hand-kept tasks still create no own chip
  const multiModel = redesignModel()
  multiModel.groups = [{
    project: 'compost-rota',
    rows: [
      { key: 'row:own:1', project: 'compost-rota', title: 'Turn the compost heap', steps: ['- [ ] Water the heap'], isOwn: true },
      { key: 'row:own:2', project: 'compost-rota', title: 'Check compost temperature', steps: ['- [ ] Measure temperature'], isOwn: true },
    ],
  }]
  const multiDom = await pageDom(await sourcePage(), multiModel, { width: 1280 })
  assert.equal(rowAgent(multiDom, 'own'), undefined)

  // A hand-kept task written by Codex counts under Codex's badge (`needs you`, not `open`) and creates no own chip.
  const questionModel = {
    ...redesignModel(),
    asks: [{
      key: 'ask:own:1',
      project: 'compost-rota',
      task: 'Turn the compost heap',
      text: 'Which bin, OK?',
      agent: 'codex',
      isOwn: true,
    }],
    groups: [],
    view: {
      now: 0,
      n: 1,
      questions: 1,
      stuck: 0,
      versions: { board: '0.0.0', package: null },
      agents: [{
        agent: 'codex',
        name: 'Codex',
        icon: 'codex',
        last: 0,
        isUnreadable: false,
        counts: { open: 1, needs: 1, stopped: 0, done: 0, older: 0 },
        cards: [{ key: 'ask:own:1', kind: 'question', agent: 'codex', project: 'compost-rota', repo: 'compost-rota', at: 0 }],
        open: [],
        stopped: [],
        done: [],
        older: [],
      }],
      needs: { n: 1, questions: 1, stuck: 0, cards: [{ key: 'ask:own:1', kind: 'question', agent: 'codex', project: 'compost-rota', repo: 'compost-rota', at: 0 }], older: [] },
      working: [],
      all: {
        counts: { open: 1, needs: 1, stopped: 0, done: 0, older: 0 },
        cards: [{ key: 'ask:own:1', kind: 'question', agent: 'codex', project: 'compost-rota', repo: 'compost-rota', at: 0 }],
        open: [],
        stopped: [],
        done: [],
        older: [],
        isHidden: true,
      },
      projects: [],
    },
  }
  const questionDom = await pageDom(await sourcePage(), questionModel, { width: 1280 })
  assert.equal(rowAgent(questionDom, 'own'), undefined)
  const codexChip = rowAgent(questionDom, 'codex')
  assert.equal(badgeOf(codexChip).textContent, '1')
  assert.match(codexChip.getAttribute('aria-label'), /1 needs you/)
})

test('a hand-written own task with one unfinished step shows no Last: for it and one Done button per step', async () => {
  const model = redesignModel()
  model.groups = [{
    project: 'home',
    rows: [{
      key: 'row:own:1', project: 'home', title: 'Draft the notes', isOwn: true,
      steps: [{ text: 'Draft the notes', note: '', status: 'todo', isCurrent: true }],
      next: 'Draft the notes',
    }],
  }]
  const dom = await pageDom(await sourcePage(), model, { width: 1280 })
  const board = dom.node('board').textContent
  assert.ok(!board.includes('Last: Draft the notes'), board)
  assert.equal(dom.buttons().filter(button => button.textContent === 'Done: Draft the notes').length, 1)
})

test('an own task with a finished step still shows Last: for the finished step', async () => {
  const model = redesignModel()
  model.groups = [{
    project: 'home',
    rows: [{
      key: 'row:own:1', project: 'home', title: 'Draft the notes', isOwn: true,
      steps: [
        { text: 'Draft the outline', note: '', status: 'done', isCurrent: false },
        { text: 'Draft the notes', note: '', status: 'todo', isCurrent: true },
      ],
      next: 'Draft the notes',
    }],
  }]
  const dom = await pageDom(await sourcePage(), model, { width: 1280 })
  const board = dom.node('board').textContent
  assert.ok(board.includes('Last: Draft the outline'), board)
  assert.ok(!board.includes('Last: Draft the notes'), board)
  assert.equal(dom.buttons().filter(button => button.textContent === 'Done: Draft the notes').length, 1)
  assert.equal(dom.buttons().filter(button => button.textContent === 'Done: Draft the outline').length, 0)
})

test('a hand-written own task with two open steps with the same text shows one Done button per step, and each press names its own step', async () => {
  const text = `## home\n### Draft the notes\n- [ ] Draft the notes\n- [ ] Draft the notes\n`
  const dom = await pageDom(await sourcePage('en'), await sourceModel(text, ONE_LINE_NOW))
  const done = dom.buttons().filter(button => button.textContent === 'Done: Draft the notes')
  assert.equal(done.length, 2, dom.buttons().map(button => button.textContent).join(' | '))
  for (const button of done) button.click()
  await dom.flush()
  const ticks = dom.requests.filter(request => request.body.type === 'tick')
  assert.equal(ticks.length, 2)
  assert.ok(ticks.every(request => request.body.text === 'Draft the notes'))
  assert.equal(new Set(ticks.map(request => request.body.line)).size, 2, 'each press names its own step by its file line')
})

// The line's words live in its fold inner; the harness keeps the static HTML's nesting flat, so the inner node is read directly (in a browser it is the box's only child).
const awayLine = dom => dom.node('away-line-in').textContent
const awayAfter = async (base, later, minutes, opts = {}) => {
  const dom = await pageDom(await sourcePage('en'), base, { now: ONE_LINE_NOW, ...opts })
  dom.hideTab()
  dom.setNow(ONE_LINE_NOW + minutes * 60 * 1000)
  dom.showTab()
  await dom.redraw(later)
  await dom.settle()
  return dom
}

test('coming back after 5 minutes shows one line with what changed while away', async () => {
  const base = cardsModel('codex')
  const later = {
    ...base,
    asks: [...base.asks, { ...base.asks[0], key: 'ask-2', task: 'Second plan', text: 'Second, OK?' }],
    groups: [],
    recent: [{ ...base.groups[0].rows[0] }],
  }
  const dom = await awayAfter(base, later, 42)
  assert.equal(awayLine(dom), 'Away for 42 min · Codex asked a question · 1 task done')
})

test('the away lead counts whole hours from an hour', async () => {
  const base = cardsModel('codex')
  const later = {
    ...base,
    asks: [...base.asks, { ...base.asks[0], key: 'ask-2', task: 'Second plan', text: 'Second, OK?' }],
    groups: [],
    recent: [{ ...base.groups[0].rows[0] }],
  }
  const dom = await awayAfter(base, later, 130)
  assert.equal(awayLine(dom), 'Away for 2 h · Codex asked a question · 1 task done')
})

test('no away line when the tab was hidden for less than 5 minutes', async () => {
  const base = cardsModel('codex')
  const later = { ...base, asks: [...base.asks, { ...base.asks[0], key: 'ask-2', task: 'Second plan', text: 'Second, OK?' }] }
  const dom = await awayAfter(base, later, 4)
  assert.equal(awayLine(dom), '')
})

// #715 reopen: the time away ends when the tab is visible again, not when the next refresh arrives.
const awayReturnThenPoll = async (base, later, hiddenMs, pollMs) => {
  const dom = await pageDom(await sourcePage('en'), base, { now: ONE_LINE_NOW })
  dom.hideTab()
  dom.setNow(ONE_LINE_NOW + hiddenMs)
  dom.showTab()
  dom.setNow(ONE_LINE_NOW + pollMs)
  await dom.redraw(later)
  await dom.settle()
  return dom
}

test('hidden for 4:59, back, and the refresh at 5:01 shows no away line', async () => {
  const base = cardsModel('codex')
  const later = { ...base, asks: [...base.asks, { ...base.asks[0], key: 'ask-2', task: 'Second plan', text: 'Second, OK?' }] }
  const dom = await awayReturnThenPoll(base, later, (4 * 60 + 59) * 1000, (5 * 60 + 1) * 1000)
  assert.equal(awayLine(dom), '')
})

test('hidden for 5:01, back, and a later refresh says away for 5 min', async () => {
  const base = cardsModel('codex')
  const later = { ...base, asks: [...base.asks, { ...base.asks[0], key: 'ask-2', task: 'Second plan', text: 'Second, OK?' }] }
  const dom = await awayReturnThenPoll(base, later, (5 * 60 + 1) * 1000, 7 * 60 * 1000)
  assert.equal(awayLine(dom), 'Away for 5 min · Codex asked a question')
})

test('a refresh while the tab is still hidden keeps the away snapshot for the return', async () => {
  const base = cardsModel('codex')
  const later = {
    ...base,
    asks: [...base.asks, { ...base.asks[0], key: 'ask-2', task: 'Second plan', text: 'Second, OK?' }],
    groups: [],
    recent: [{ ...base.groups[0].rows[0] }],
  }
  const dom = await pageDom(await sourcePage('en'), base, { now: ONE_LINE_NOW })
  dom.hideTab()
  dom.setNow(ONE_LINE_NOW + 1 * 60 * 1000)
  await dom.redraw(base)
  await dom.settle()
  assert.equal(awayLine(dom), '')
  dom.setNow(ONE_LINE_NOW + 42 * 60 * 1000)
  dom.showTab()
  await dom.redraw(later)
  await dom.settle()
  assert.equal(awayLine(dom), 'Away for 42 min · Codex asked a question · 1 task done')
})

test('no away line when nothing changed while away', async () => {
  const base = cardsModel('codex')
  const dom = await awayAfter(base, base, 30)
  assert.equal(awayLine(dom), '')
})

test('the away line is empty on the first load', async () => {
  const dom = await pageDom(await sourcePage('en'), cardsModel('codex'))
  assert.equal(awayLine(dom), '')
})

test('a new question from an agent the board does not know by name uses the generic form', async () => {
  const base = cardsModel('codex')
  const later = { ...base, asks: [...base.asks, { ...base.asks[0], key: 'ask-mystery', agent: 'mystery', task: 'Mystery plan', text: 'Mystery, OK?' }] }
  const dom = await awayAfter(base, later, 10)
  assert.equal(awayLine(dom), 'Away for 10 min · 1 agent asked a question')
})

test('a new question from an agent named like an object member counts as one question (#974)', async () => {
  const base = cardsModel('codex')
  const later = { ...base, asks: [...base.asks, { ...base.asks[0], key: 'ask-ctor', agent: 'constructor', task: 'Ctor plan', text: 'Ctor, OK?' }] }
  const dom = await awayAfter(base, later, 10)
  assert.equal(awayLine(dom), 'Away for 10 min · 1 agent asked a question')
})

test('new questions from two agents show the agent count', async () => {
  const base = cardsModel('codex')
  const later = {
    ...base,
    asks: [
      ...base.asks,
      { ...base.asks[0], key: 'ask-2', task: 'Second plan', text: 'Second, OK?' },
      { ...base.asks[0], key: 'ask-3', agent: 'claude', task: 'Third plan', text: 'Third, OK?' },
    ],
  }
  const dom = await awayAfter(base, later, 6)
  assert.equal(awayLine(dom), 'Away for 6 min · 2 agents asked 2 questions')
})

test('a question that changed agents while away is not a new question', async () => {
  const base = cardsModel('codex')
  const later = { ...base, asks: [{ ...base.asks[0], agent: 'claude' }] }
  const dom = await awayAfter(base, later, 9)
  assert.equal(awayLine(dom), '')
})

test('an agent coming online while away shows no away line', async () => {
  const base = cardsModel('codex')
  base.groups[0].rows[0] = { ...base.groups[0].rows[0], isClosed: true }
  const later = cardsModel('codex')
  later.groups[0].rows[0] = { ...later.groups[0].rows[0], send: 'open' }
  const dom = await awayAfter(base, later, 7)
  assert.equal(awayLine(dom), '')
})

test('an agent going offline while away is named on the line', async () => {
  const base = cardsModel('codex')
  base.groups[0].rows[0] = { ...base.groups[0].rows[0], send: 'open' }
  const later = cardsModel('codex')
  later.groups[0].rows[0] = { ...later.groups[0].rows[0], isClosed: true }
  const dom = await awayAfter(base, later, 8)
  assert.equal(awayLine(dom), 'Away for 8 min · Codex is offline')
})

test('an agent the board does not know by name going offline shows the count', async () => {
  const base = cardsModel('codex')
  base.groups[0].rows.push({ ...base.groups[0].rows[0], key: 'mystery-row', agent: 'mystery', title: 'Mystery plan', send: 'open' })
  const later = cardsModel('codex')
  later.groups[0].rows.push({ ...later.groups[0].rows[0], key: 'mystery-row', agent: 'mystery', title: 'Mystery plan', isClosed: true })
  const dom = await awayAfter(base, later, 8)
  assert.equal(awayLine(dom), 'Away for 8 min · 1 agent is offline')
})

test('an agent that still can\'t be read while away is named on the line', async () => {
  const base = viewed(cardsModel('codex'))
  base.view.agents.find(agent => agent.agent === 'codex').isUnreadable = true
  const later = viewed({
    ...cardsModel('codex'),
    asks: [...cardsModel('codex').asks, { ...cardsModel('codex').asks[0], key: 'ask-2', task: 'Second plan', text: 'Second, OK?' }],
  })
  later.view.agents.find(agent => agent.agent === 'codex').isUnreadable = true
  const dom = await awayAfter(base, later, 10)
  assert.equal(awayLine(dom), 'Away for 10 min · Codex asked a question · Codex still can\'t be read')
})

test('the away line stays until you close it', async () => {
  const base = cardsModel('codex')
  const later = {
    ...base,
    asks: [...base.asks, { ...base.asks[0], key: 'ask-2', task: 'Second plan', text: 'Second, OK?' }],
    groups: [],
    recent: [{ ...base.groups[0].rows[0] }],
  }
  const dom = await awayAfter(base, later, 42)
  assert.equal(awayLine(dom), 'Away for 42 min · Codex asked a question · 1 task done')
  // A filter change does not hide it: it never hides by itself.
  rowAgent(dom, 'codex').click()
  assert.equal(awayLine(dom), 'Away for 42 min · Codex asked a question · 1 task done')
  // Only the × folds it away.
  dom.node('away-line-in').querySelectorAll('button').find(button => button.className === 'away-x').click()
  await dom.settle()
  assert.equal(awayLine(dom), '')
})

test('the away line hides when the tab is hidden a second time', async () => {
  const base = cardsModel('codex')
  const later = {
    ...base,
    asks: [...base.asks, { ...base.asks[0], key: 'ask-2', task: 'Second plan', text: 'Second, OK?' }],
    groups: [],
    recent: [{ ...base.groups[0].rows[0] }],
  }
  const dom = await awayAfter(base, later, 42)
  assert.equal(awayLine(dom), 'Away for 42 min · Codex asked a question · 1 task done')
  dom.hideTab()
  dom.setNow(ONE_LINE_NOW + 52 * 60 * 1000)
  dom.showTab()
  await dom.redraw(later)
  await dom.settle()
  assert.equal(awayLine(dom), '')
})

test('tasks done on the away line opens the Done list', async () => {
  const base = cardsModel('codex')
  const later = {
    ...base,
    asks: [...base.asks, { ...base.asks[0], key: 'ask-2', task: 'Second plan', text: 'Second, OK?' }],
    groups: [],
    recent: [{ ...base.groups[0].rows[0] }],
  }
  const dom = await awayAfter(base, later, 42, { motion: 'full' })
  assert.equal(awayLine(dom), 'Away for 42 min · Codex asked a question · 1 task done')
  // From another view the link switches to Overview first, and the line stays.
  dom.node('view-needs').click()
  assert.equal(dom.node('shell').getAttribute('data-view'), 'needs')
  assert.equal(awayLine(dom), 'Away for 42 min · Codex asked a question · 1 task done')
  dom.node('away-line-in').querySelectorAll('button').find(button => button.className === 'link').click()
  await dom.settle()
  assert.equal(dom.node('shell').getAttribute('data-view'), 'all')
  assert.equal(dom.node('view-all').getAttribute('aria-pressed'), 'true')
  // The Done list is open, and the row that finished while away is lit.
  const row = dom.query('[data-k="row"]')[0]
  assert.ok(row, 'the finished row is on the page')
  assert.ok(String(row.className).split(' ').includes('arrived'), 'the finished row glows')
  let shelf = row
  while (shelf && !(shelf.tag === 'section' && String(shelf.className).startsWith('shelf'))) shelf = shelf.parentNode
  assert.ok(shelf && String(shelf.className).includes('open'), 'the Done list is open')
})

test('new question cards get the arrive glow once', async () => {
  const base = cardsModel('codex')
  const later = {
    ...base,
    asks: [...base.asks, { ...base.asks[0], key: 'ask-2', task: 'Second plan', text: 'Second, OK?' }],
  }
  const dom = await awayAfter(base, later, 10, { motion: 'full' })
  assert.equal(awayLine(dom), 'Away for 10 min · Codex asked a question')
  const card = dom.query('[data-k="ask-2"]')[0]
  assert.ok(card, 'the new question card is on the page')
  assert.ok(String(card.className).split(' ').includes('arrived'), 'the new card glows')
  // A later refresh does not light it again: the glow is once. The refresh must redraw
  // (an unchanged board is not rebuilt), so the question's text changes.
  const changed = { ...later, asks: later.asks.map(one => one.key === 'ask-2' ? { ...one, text: 'Second, still OK?' } : one) }
  await dom.redraw(changed)
  await dom.settle()
  const again = dom.query('[data-k="ask-2"]')[0]
  assert.ok(!String(again.className).split(' ').includes('arrived'), 'the glow does not repeat')
})

test('on a wide screen the sidebar lists views, agents and projects', async () => {
  const { board, model, html } = await groupedPage()
  try {
    // The markup: the five views in order (Overview pressed), then the agents, the projects and the foot.
    assert.deepEqual([...html.matchAll(/<button[^>]*id="view-(\w+)"/g)].map(found => found[1]), ['all', 'needs', 'working', 'others', 'done'])
    assert.match(html, /id="view-all"[^>]*aria-pressed="true"/)
    const at = id => html.indexOf(`id="${id}"`)
    assert.ok(at('side-views') < at('side-agent-group') && at('side-agent-group') < at('side-project-group') && at('side-project-group') < at('side-foot'))
    // From 560px the sidebar shows (a rail of icons first, 232px from 800px); below that the icon row stays.
    const wide = mediaBlocks(html, '(min-width:560px)').join('\n')
    assert.ok(wide.includes('.side{display:flex'), 'the sidebar shows from 560px')
    assert.ok(wide.includes('grid-template-columns:232px minmax(0,1fr)') && wide.includes('.shell[data-rail="1"]{grid-template-columns:64px minmax(0,1fr)}'))
    assert.ok(wide.includes('.head,.agents-in{display:none}'), 'the icon row gives way to the sidebar')
    assert.match(html, /\.side\{display:none\}/)
    const dom = await pageDom(html, model, { width: 1280 })
    // Every view carries the number of what it shows, the same as the heading on the board.
    const heading = name => descendants(dom.node(name)).find(node => node.className === 'count')?.textContent
    assert.equal(dom.node('count-needs').textContent, String(model.view.needs.n))
    assert.equal(dom.node('count-working').textContent, heading('working-now'))
    assert.ok(Number(dom.node('count-others').textContent) > 0)
    // The agents of the icon row, with the same labels and numbers, and the projects that have something open.
    assert.deepEqual(dom.node('side-agents').querySelectorAll('[data-agent]').map(node => node.getAttribute('data-agent')), ['codex', 'gemini', 'cursor'])
    for (const id of ['codex', 'gemini', 'cursor']) assert.equal(sideAgent(dom, id).getAttribute('aria-label'), rowAgent(dom, id).getAttribute('aria-label'), id)
    assert.equal(badgeOf(sideAgent(dom, 'codex')).textContent, '1')
    assert.deepEqual(dom.node('side-projects').querySelectorAll('[data-project]').map(node => node.getAttribute('data-project')), ['client-repo', 'deep-project', 'docs-repo', 'shared-repo'])
    assert.equal(projectCount(dom, 'docs-repo'), '1')
    assert.equal(dom.node('side-agent-group').hidden, false)
    assert.equal(dom.node('side-project-group').hidden, false)
  } finally { await board.close() }
})

test('picking a view shows only that section', async () => {
  const { board, model, html } = await groupedPage()
  try {
    const dom = await pageDom(html, model, { width: 1280 })
    // The page hides every section but the chosen one at every width (outside the 560px+ block); Overview shows them all.
    const wideAt = html.indexOf('@media (min-width:560px)')
    for (const view of ['needs', 'working', 'others', 'done']) {
      const rule = `.shell[data-view="${view}"] #board>[data-sec]:not([data-sec="${view}"])`
      const at = html.indexOf(rule)
      assert.ok(at !== -1 && at < wideAt, `${view} view rule applies below 560px too`)
    }
    for (const name of ['needs', 'working', 'others', 'done', 'all']) {
      dom.node(`view-${name}`).click()
      await dom.flush()
      assert.equal(dom.node('shell').getAttribute('data-view'), name)
      for (const one of ['all', 'needs', 'working', 'others', 'done']) assert.equal(dom.node(`view-${one}`).getAttribute('aria-pressed'), String(one === name), `${name}: ${one}`)
    }
    // Done opens its list so the finished work is in view.
    dom.node('view-done').click()
    const shelf = descendants(dom.node('board').childNodes.find(node => node.getAttribute('data-sec') === 'done')).find(node => node.tag === 'section' && String(node.className).split(' ').includes('shelf'))
    assert.ok(String(shelf.className).split(' ').includes('open'))
    // A view press changes only what is shown: the filter and the counts stay as they were.
    rowAgent(dom, 'codex').click()
    dom.node('view-needs').click()
    assert.equal(sideAgent(dom, 'codex').getAttribute('aria-pressed'), 'true')
    assert.equal(dom.node('count-needs').textContent, '1')
  } finally { await board.close() }
})

test('with a project filter on, an empty Needs you says how many questions wait elsewhere, not that nothing needs you (#1144)', async () => {
  const { board, model, html } = await projectBoard()
  try {
    const dom = await pageDom(html, model, { width: 1280 })
    assert.equal(dom.node('count-needs').textContent, '3')
    sideProject(dom, 'other-fix-project').click()
    const needs = shownWords(dom.node('needs'))
    assert.ok(needs.includes(EN.pgNoQuestionsElsewhere('other-fix-project', 3)), needs)
    assert.ok(!needs.includes(EN.pgNothing), needs)
    assert.ok(needs.includes(EN.clearFilters), needs)
    // The project that holds the questions shows them, with no empty line at all.
    sideProject(dom, 'other-fix-project').click()
    sideProject(dom, 'shared-fix-project').click()
    const shared = shownWords(dom.node('needs'))
    assert.ok(shared.includes('Blue or green?'), shared)
    assert.ok(!shared.includes(EN.pgNoQuestions('shared-fix-project')) && !shared.includes('more wait elsewhere'), shared)
  } finally { await board.close() }
})

test('a project and an agent filter combine', async () => {
  const { board, model, html } = await projectBoard()
  try {
    const dom = await pageDom(html, model, { width: 1280 })
    const open = () => ['needs', 'working', 'others'].map(name => dom.node(`count-${name}`).textContent)
    assert.deepEqual(open(), ['3', '2', '2'])
    // The project filter keeps that project's questions, tasks and other work.
    sideProject(dom, 'shared-fix-project').click()
    assert.equal(sideProject(dom, 'shared-fix-project').getAttribute('aria-pressed'), 'true')
    assert.deepEqual(open(), ['3', '1', '2'])
    assert.ok(!sectionWords(dom, 'working').includes('Continue the other plan'))
    // An agent on top of it keeps what both allow, and the other projects' numbers follow the agent.
    sideAgent(dom, 'cursor').click()
    assert.deepEqual(open(), ['1', '', ''])
    assert.ok(shownWords(dom.node('needs')).includes('Unblock the shared plan') && !shownWords(dom.node('needs')).includes('Blue or green?'))
    assert.equal(projectCount(dom, 'shared-fix-project'), '1')
    assert.equal(projectCount(dom, 'other-fix-project'), '')
    // A project the pressed agent has nothing in says so; each filter clears on its own.
    sideProject(dom, 'other-fix-project').click()
    assert.deepEqual(open(), ['', '', ''])
    assert.ok(shownWords(dom.node('needs')).includes(EN.pgNoQuestionsElsewhere(EN.agentNames.cursor, 3)), shownWords(dom.node('needs')))
    sideProject(dom, 'other-fix-project').click()
    assert.equal(sideProject(dom, 'other-fix-project').getAttribute('aria-pressed'), 'false')
    assert.deepEqual(open(), ['1', '', ''])
    sideAgent(dom, 'cursor').click()
    assert.deepEqual(open(), ['3', '2', '2'])
  } finally { await board.close() }
})

test('filter bar keeps done-only and zero-count selected projects and leaves shared Cursor surface unclassified', async () => {
  const runtime = await sourceBoard()
  const now = Date.now()
  const progress = [
    '## done-only-repo',
    '<!-- auto session=s1848d1 agent=codex state=done updated=' + new Date(now).toISOString() + ' -->',
    '### Shipped feature',
    '- [x] Merged release',
    '<!-- /auto session=s1848d1 -->',
    '',
    '## active-claude-repo',
    '<!-- auto session=s1848c1 agent=claude state=waiting updated=' + new Date(now).toISOString() + ' -->',
    '### Review diff',
    '- [?] Deploy now?',
    '<!-- /auto session=s1848c1 -->',
    '',
    '## cursor-work',
    '<!-- auto session=s1848u1 agent=cursor state=waiting updated=' + new Date(now).toISOString() + ' -->',
    '### Cursor shared session',
    '- [?] Shared Cursor surface?',
    '<!-- /auto session=s1848u1 -->',
    '',
    '## cursor-cli-work',
    '<!-- auto session=s1848u2 agent=cursor state=waiting updated=' + new Date(now).toISOString() + ' -->',
    '### Cursor CLI session',
    '- [?] Explicit CLI surface?',
    '<!-- /auto session=s1848u2 -->',
  ].join('\n')
  const parsed = runtime.parseProgress(progress)
  const view = runtime.buildView(parsed, [], null, now, 0, {}, EN)
  const model = runtime.serveModel(
    view,
    [],
    EN,
    new Set(),
    false,
    {
      connections: [],
      mailboxes: [
        { id: 'c1', agent: 'cursor', session: 's1848u1', turn: 't1', scope: 'mailbox', surface: 'IDE (Composer)', updated: now },
        { id: 'c2', agent: 'cursor', session: 's1848u2', turn: 't2', scope: 'mailbox', surface: 'cursor-agent CLI', updated: now },
      ],
      messages: [],
    },
    false,
    { now, repoOf: () => null, versions: { board: '1.2.3', package: null } },
  )
  const dom = await pageDom(await sourcePage(), model, { width: 1280 })
  const projOpt = name => pressWalk(dom.node('filter-bar')).find(n => n.tag === 'button' && n.getAttribute('role') === 'menuitemcheckbox' && n.textContent.startsWith(name))
  const agentOpt = name => pressWalk(dom.node('filter-bar')).find(n => n.tag === 'button' && n.getAttribute('role') === 'menuitemcheckbox' && n.textContent.startsWith(name))
  const ifaceOpt = name => pressWalk(dom.node('filter-bar')).find(n => n.tag === 'button' && n.getAttribute('role') === 'menuitemcheckbox' && n.textContent.startsWith(name))
  const projChip = () => dom.node('filter-bar').childNodes.find(n => n.getAttribute('data-filter-kind') === 'project').childNodes[0]
  // Done-only project stays selected in the Project menu (not cleared by drawSide).
  projOpt('done-only-repo').click()
  assert.equal(projOpt('done-only-repo').getAttribute('aria-checked'), 'true')
  assert.equal(projChip().getAttribute('data-active'), '1')
  // Choosing an AI with zero items in done-only-repo keeps done-only-repo visible and checked at count 0.
  agentOpt('Claude Code').click()
  const stillThere = projOpt('done-only-repo')
  assert.ok(stillThere)
  assert.equal(stillThere.getAttribute('aria-checked'), 'true')
  assert.equal(stillThere.childNodes[1].textContent, '0')
  stillThere.click()
  assert.equal(projChip().getAttribute('data-active'), '0')
  assert.equal(projOpt('done-only-repo'), undefined)
  dom.node('filter-clear').click()
  // Cursor IDE (Composer) is shared with cursor-agent CLI and stays out of App; explicit cursor-agent CLI counts under CLI (3 total).
  assert.equal(ifaceOpt(EN.pgInterfaceApp).childNodes[1].textContent, '0')
  assert.equal(ifaceOpt(EN.pgInterfaceCli).childNodes[1].textContent, '3')
  ifaceOpt(EN.pgInterfaceApp).click()
  assert.ok(!shownWords(dom.node('needs')).includes('Shared Cursor surface?'))
  ifaceOpt(EN.pgInterfaceApp).click()
  ifaceOpt(EN.pgInterfaceCli).click()
  assert.ok(shownWords(dom.node('needs')).includes('Explicit CLI surface?'))
  assert.ok(!shownWords(dom.node('needs')).includes('Shared Cursor surface?'))
})

test('stale saved agent filter clears cleanly and LAN models preserve interface classification', async () => {
  const runtime = await sourceBoard()
  const now = Date.now()
  const progress = [
    '## app-repo',
    '<!-- auto session=s1848lan1 agent=codex state=waiting updated=' + new Date(now).toISOString() + ' -->',
    '### Codex desktop task',
    '- [?] Approve desktop edit?',
    '<!-- /auto session=s1848lan1 -->',
    '',
    '## app-row-repo',
    '<!-- auto session=s1848lan2 agent=codex state=working updated=' + new Date(now).toISOString() + ' -->',
    '### Running desktop build',
    '- [~] Bundle assets',
    '<!-- /auto session=s1848lan2 -->',
  ].join('\n')
  const parsed = runtime.parseProgress(progress)
  const view = runtime.buildView(parsed, [], null, now, 0, {}, EN)
  const messaging = {
    connections: [
      { id: 'd1', agent: 'codex', session: 's1848lan1', turn: 't1', scope: 'live', surface: 'Codex desktop app', updated: now },
      { id: 'd2', agent: 'codex', session: 's1848lan2', turn: 't2', scope: 'live', surface: 'Codex desktop app', updated: now },
    ],
    mailboxes: [],
    messages: [],
  }
  const lanModel = runtime.serveModel(view, [], EN, new Set(), true, runtime.handledOnly(messaging), false, { now, repoOf: () => null, versions: { board: '1.2.3', package: null } })
  assert.equal(lanModel.asks[0].surface, 'Codex desktop app')
  assert.equal(lanModel.groups[0].rows[0].surface, 'Codex desktop app')
  const dom = await pageDom(await sourcePage(), lanModel, { width: 1280, storage: new Map([['agent-board.filter', 'gemini']]) })
  // Absent stored agent 'gemini' is cleared from pg.filters.agents so Codex questions still show.
  assert.ok(shownWords(dom.node('needs')).includes('Approve desktop edit?'))
  assert.equal(dom.node('filter-clear').hidden, true)
  // On LAN, Codex desktop app session still counts under App (2 items: 1 question + 1 working row).
  const ifaceOpt = name => pressWalk(dom.node('filter-bar')).find(n => n.tag === 'button' && n.getAttribute('role') === 'menuitemcheckbox' && n.textContent.startsWith(name))
  assert.equal(ifaceOpt(EN.pgInterfaceApp).childNodes[1].textContent, '2')
  assert.equal(ifaceOpt(EN.pgInterfaceCli).childNodes[1].textContent, '0')
  ifaceOpt(EN.pgInterfaceApp).click()
  assert.ok(shownWords(dom.node('needs')).includes('Approve desktop edit?'))
})

test('completed Codex desktop task keeps App classification in Done shelf', async () => {
  const runtime = await sourceBoard()
  const now = Date.now()
  const session = '019a0000-0000-7000-8000-000000001848'
  const session2 = '019a0000-0000-7000-8000-000000001849'
  const progress = [
    '## desktop-done-repo',
    `<!-- auto session=s1848app1 resume=${session} agent=codex state=done updated=${new Date(now).toISOString()} -->`,
    '### Desktop refactor finished',
    '- [x] Ship UI update',
    `<!-- /auto session=s1848app1 -->`,
    '',
    '## desktop-stopped-repo',
    `<!-- auto session=s1848app2 resume=${session2} agent=codex state=ended updated=${new Date(now - 60_000).toISOString()} -->`,
    '### Earlier ended desktop task',
    '- [~] Wait for check',
    `<!-- /auto session=s1848app2 -->`,
  ].join('\n')
  const parsed = runtime.parseProgress(progress)
  const view = runtime.buildView(parsed, [], null, now, 0, {}, EN)
  assert.equal(runtime.sessionState(view, 'codex', session2), 'ended')
  const messaging = {
    connections: [
      { id: 'd1848', agent: 'codex', session, turn: 't1', scope: 'live', surface: 'Codex desktop app', updated: now },
      { id: 'd1849', agent: 'codex', session: session2, turn: 't2', scope: 'live', surface: 'Codex desktop app', updated: now },
    ],
    mailboxes: [
      { id: 'm1848', agent: 'codex', session, turn: 't0', scope: 'mailbox', surface: 'Codex desktop app', updated: now },
    ],
    messages: [],
  }
  const opts = { now, repoOf: () => null, versions: { board: '1.2.3', package: null } }
  const model = runtime.serveModel(view, [], EN, new Set(), false, messaging, false, opts)
  const lanModel = runtime.serveModel(view, [], EN, new Set(), true, runtime.handledOnly(messaging), false, opts)
  for (const m of [model, lanModel]) {
    assert.equal(m.finished.length, 1)
    assert.equal(m.finished[0].surface, 'Codex desktop app')
    assert.equal('sessionId' in m.finished[0], false)
    assert.equal(m.recent[0].surface, 'Codex desktop app')
  }
  assert.equal('dir' in lanModel.finished[0], false)
  const dom = await pageDom(await sourcePage(), model, { width: 1280 })
  const ifaceOpt = name => pressWalk(dom.node('filter-bar')).find(n => n.tag === 'button' && n.getAttribute('role') === 'menuitemcheckbox' && n.textContent.startsWith(name))
  assert.equal(ifaceOpt(EN.pgInterfaceApp).childNodes[1].textContent, '2')
  assert.equal(ifaceOpt(EN.pgInterfaceCli).childNodes[1].textContent, '0')
  ifaceOpt(EN.pgInterfaceApp).click()
  assert.equal(dom.node('count-done').textContent, '1')
  assert.ok(sectionWords(dom, 'done').includes('Desktop refactor finished'))
})

test('a project in the sidebar counts its questions, working tasks and other work, and leaves its stopped and finished tasks out', async () => {
  const { board, model, html } = await projectBoard()
  try {
    const dom = await pageDom(html, model, { width: 1280 })
    // shared-fix-project: two questions and one stuck task wait on the person (3), one task is working, one is hand-kept
    // (the stopped task is not open); other-fix-project has one working task.
    assert.deepEqual(dom.node('side-projects').querySelectorAll('[data-project]').map(node => `${node.getAttribute('data-project')}:${projectCount(dom, node.getAttribute('data-project'))}`), ['other-fix-project:1', 'shared-fix-project:5'])
    assert.equal(model.view.all.stopped.length, 1)
    // The Other work view counts the stopped task apart from its open one.
    assert.equal(dom.node('count-others').textContent, '2')
    // A stopped task with a question: the question is a card on the sheet, counted once as waiting, and the task is not also a row.
    const runtime = await sourceBoard()
    const project = 'stopped-question-project'
    const projects = runtime.parseProgress(`## ${project}\n### Review the idle hand-kept plan\n- [?] Blue or green?\n`)
    const seen = { [runtime.taskFingerprint(project, projects[0].tasks[0])]: groupedNow - runtime.IDLE_MS - 1 }
    const view = runtime.buildView(projects, [], null, groupedNow, 0, {}, EN, [], seen)
    const idle = runtime.serveModel(view, [], EN, new Set(), false, undefined, false, { now: groupedNow, repoOf: () => null, versions: { board: '1.2.3', package: null } })
    assert.equal(idle.view.all.stopped.length, 1)
    assert.equal(idle.view.all.open.length, 0)
    const stopped = await pageDom(runtime.servePage(EN, 'synthetic', false, 0, true), idle, { width: 1280 })
    assert.equal(projectCount(stopped, project), '1')
    assert.equal(stopped.node('count-needs').textContent, '1')
    assert.equal(stopped.node('count-working').textContent, '')
  } finally { await board.close() }
})

test('the tab title, the Needs you flag, the agent badges and the sidebar show the same count', async () => {
  const { board, model, html } = await groupedPage()
  try {
    const dom = await pageDom(html, model, { width: 1280 })
    const expected = model.view.needs.n
    assert.equal(dom.title(), EN.pgTabTitle(expected))
    assert.equal(dom.node('count-needs').textContent, String(expected))
    const flags = dom.node('board').querySelectorAll('[data-needs-count]')
    assert.ok(flags.length > 0 && flags.every(flag => Number(flag.getAttribute('data-needs-count')) === expected))
    const badges = ['codex', 'gemini', 'cursor'].map(id => Number(badgeOf(rowAgent(dom, id))?.textContent ?? 0))
    assert.equal(badges.reduce((sum, one) => sum + one, 0), expected)
    // Nothing waiting: the title goes back to the plain name, the sidebar number and the badges leave, and the icons keep their order.
    const next = structuredClone(model)
    const order = dom.node('chips').querySelectorAll('[data-agent]').map(node => node.getAttribute('data-agent'))
    next.view.n = next.view.needs.n = 0
    next.view.needs.questions = 0
    next.view.needs.stuck = 0
    next.view.needs.cards = []
    next.view.agents.forEach(agent => { agent.counts.needs = 0; agent.cards = [] })
    await dom.redraw(next)
    await dom.settle()
    assert.equal(dom.title(), 'Agent Board')
    assert.equal(dom.node('count-needs').textContent, '')
    assert.deepEqual(dom.node('chips').querySelectorAll('[data-agent]').map(node => node.getAttribute('data-agent')), order)
    assert.equal(descendants(dom.node('chips')).filter(node => String(node.className).startsWith('badge')).length, 0)
  } finally { await board.close() }
})

test('the Other work view shows its rows or says there are none', async () => {
  const model = redesignModel()
  model.groups = []
  model.stopped = []
  const dom = await pageDom(await sourcePage(), model, { width: 1280 })
  const others = () => dom.node('board').childNodes.find(node => node.getAttribute('data-sec') === 'others')
  // Overview leaves an empty Other work out; the view says there is none.
  assert.equal(String(others().className).split(' ').includes('gone'), true)
  dom.node('view-others').click()
  await dom.settle()
  assert.equal(dom.node('shell').getAttribute('data-view'), 'others')
  assert.equal(String(others().className).split(' ').includes('gone'), false)
  assert.ok(shownWords(others()).includes(EN.pgNoOthers), shownWords(others()))
  // With no filter on, there is nothing to clear.
  assert.ok(!shownWords(others()).includes(EN.clearFilters), shownWords(others()))
  // With rows, the view lists them and no empty line.
  const full = await pageDom(await sourcePage(), redesignModel(), { width: 1280 })
  full.node('view-others').click()
  await full.settle()
  const sec = full.node('board').childNodes.find(node => node.getAttribute('data-sec') === 'others' && shownWords(node).includes('Due plan'))
  assert.ok(sec)
  assert.ok(!shownWords(sec).includes(EN.pgNoOthers))
})

// #1023: the first screen says at a glance whether anything needs you, and whether the page is current.
const pulseWalk = node => node.childNodes.flatMap(child => [child, ...pulseWalk(child)])
const hasClassName = (node, name) => String(node.className ?? '').split(' ').includes(name)

test('an empty Needs you says nothing needs you and when it last checked', async () => {
  const model = redesignModel()
  model.asks = []
  const now = 1_000_000_000_000
  const dom = await pageDom(await sourcePage(), model, { now, width: 1280 })
  const needs = dom.node('board').childNodes.find(node => node.getAttribute('data-sec') === 'needs')
  assert.ok(shownWords(needs).includes(EN.pgNothing), shownWords(needs))
  assert.equal(EN.pgNothing, 'Nothing needs you')
  // The freshness button beside the filters says when the page last heard from the board.
  const sync = dom.node('sync')
  assert.equal(sync.textContent, EN.justNow)
  assert.equal(sync.getAttribute('aria-label'), EN.pgSyncHint(EN.justNow))
  // Nothing waits, so there is no Needs you count to press.
  assert.equal(dom.node('jump-needs').hidden, true)
  // A minute and a half later, before the next answer, the line says so.
  dom.setNow(now + 90_000)
  dom.node('view-all').click()
  assert.equal(sync.textContent, EN.minutesAgo(1))
  assert.equal(hasClassName(sync, 'is-stale'), false)
  // The next answer from the board makes it current again.
  await dom.redraw(model)
  await dom.settle()
  assert.equal(sync.textContent, EN.justNow)
})

test('a page whose poll has failed for 10 s says its data may be stale', async () => {
  const now = 1_000_000_000_000
  let polls = 0
  const model = redesignModel()
  const dom = await pageDom(await sourcePage(), model, { now, width: 1280, getBoard: async () => {
    polls += 1
    if (polls === 2 || polls === 3) throw new Error('Synthetic offline')
    return { ok: true, json: async () => ({ model, now: 1 }) }
  } })
  const sync = dom.node('sync')
  const isStale = () => hasClassName(dom.node('board'), 'stale')
  assert.equal(sync.textContent, EN.justNow)
  assert.equal(isStale(), false)
  // One failed poll is not yet stale: the page says it is offline, and keeps its rows.
  dom.setNow(now + 4_000)
  await dom.redraw(model)
  await dom.settle()
  assert.equal(isStale(), false)
  assert.equal(hasClassName(sync, 'is-stale'), false)
  // Ten seconds without an answer: the button turns into the stale pill, and the rows dim.
  dom.setNow(now + 11_000)
  await dom.redraw(model)
  await dom.settle()
  assert.equal(isStale(), true)
  assert.equal(hasClassName(sync, 'is-stale'), true)
  assert.equal(sync.textContent, EN.pgStaleShort('11s'))
  assert.equal(sync.getAttribute('aria-label'), EN.pgStaleHint('11s'))
  // The next good poll says so again and undims the rows.
  dom.setNow(now + 12_000)
  await dom.redraw(model)
  await dom.settle()
  assert.equal(isStale(), false)
  assert.equal(hasClassName(sync, 'is-stale'), false)
  assert.equal(sync.textContent, EN.justNow)
  // A held request that never comes back is stale too, after two minutes with no answer at all.
  dom.setNow(now + 12_000 + 120_000)
  dom.node('view-all').click()
  assert.equal(isStale(), true)
  assert.equal(sync.textContent, EN.pgStaleShort('2m'))
})

test('a page whose board answers only with a note for 10 s says its data may be stale', async () => {
  const now = 1_000_000_000_000
  let polls = 0
  const model = redesignModel()
  const dom = await pageDom(await sourcePage(), model, { now, width: 1280, getBoard: async () => {
    polls += 1
    // An unreadable progress.md: the board answers, with a note and no board.
    if (polls >= 2 && polls <= 3) return { ok: false, json: async () => ({ ok: false, note: 'Synthetic unreadable board' }) }
    return { ok: true, json: async () => ({ model, now: 1 }) }
  } })
  const sync = dom.node('sync')
  const isStale = () => hasClassName(dom.node('board'), 'stale')
  dom.setNow(now + 4_000)
  await dom.redraw(model)
  await dom.settle()
  assert.equal(isStale(), false)
  dom.setNow(now + 11_000)
  await dom.redraw(model)
  await dom.settle()
  assert.equal(isStale(), true)
  assert.equal(sync.textContent, EN.pgStaleShort('11s'))
  dom.setNow(now + 12_000)
  await dom.redraw(model)
  await dom.settle()
  assert.equal(isStale(), false)
  assert.equal(sync.textContent, EN.justNow)
})

test('the summary line counts what the tabs count', async () => {
  const model = viewed(redesignModel())
  const due = model.view.all.open.find(ref => ref.key === 'Due plan')
  model.view.working = [due]
  model.view.all.open = model.view.all.open.filter(ref => ref.key !== 'Due plan')
  const dom = await pageDom(await sourcePage(), model, { width: 1280 })
  const pill = id => dom.node(id).textContent
  assert.equal(pill('jump-needs'), dom.node('count-needs').textContent)
  assert.equal(pill('jump-needs'), '2')
  assert.equal(dom.node('jump-needs').getAttribute('aria-label'), EN.pgPulseNeeds(2))
  assert.equal(pill('jump-run'), dom.node('count-working').textContent)
  assert.equal(pill('jump-run'), '1')
  assert.equal(pill('jump-stop'), '1')
  assert.equal(dom.node('jump-stop').getAttribute('aria-label'), EN.pgPulseStopped(1))
  assert.equal(pill('jump-done'), '1')
  assert.equal(dom.node('jump-done').getAttribute('aria-label'), EN.pgPulseDone(1))
  // Each count is one press from its list; on Needs you itself, its own count steps aside.
  dom.node('jump-run').click()
  assert.equal(dom.node('shell').getAttribute('data-view'), 'working')
  assert.equal(dom.node('jump-run').getAttribute('aria-pressed'), 'true')
  dom.node('jump-needs').click()
  assert.equal(dom.node('shell').getAttribute('data-view'), 'needs')
  assert.equal(dom.node('jump-needs').hidden, true)
  // Under an agent filter the counts follow the same filter as the tabs.
  const filtered = await pageDom(await sourcePage(), model, { width: 1280, storage: new Map([['agent-board.filter', 'gemini']]) })
  assert.equal(filtered.node('jump-needs').textContent, filtered.node('count-needs').textContent)
  assert.equal(filtered.node('jump-needs').textContent, '1')
  assert.equal(filtered.node('jump-run').textContent, '0')
  assert.equal(filtered.node('jump-done').textContent, '0')
})

test('idle and stopped sessions fold under a count and one press opens them', async () => {
  const dom = await pageDom(await sourcePage(), redesignModel(), { width: 1280 })
  const shelfOf = node => [node, ...pulseWalk(node)].find(one => hasClassName(one, 'shelf'))
  const headOf = node => pulseWalk(node).find(one => hasClassName(one, 'shelf-head'))
  const foldOf = node => pulseWalk(node).find(one => hasClassName(one, 'fold'))
  // On the Overview, only Needs you and Working are open: idle work folds under its count, closed.
  const idle = shelfOf(dom.node('board').childNodes.find(node => node.getAttribute('data-sec') === 'others' && shownWords(node).includes(EN.pgOthers)))
  assert.ok(idle)
  assert.equal(headOf(idle).textContent, EN.pgOthers + '1')
  assert.equal(hasClassName(idle, 'open'), false)
  assert.equal(foldOf(idle).inert, true)
  assert.equal(headOf(idle).getAttribute('aria-expanded'), 'false')
  // One press opens it, and the choice survives the next poll.
  headOf(idle).click()
  assert.equal(hasClassName(idle, 'open'), true)
  assert.equal(foldOf(idle).inert, false)
  await dom.redraw(redesignModel())
  await dom.settle()
  const idleAgain = shelfOf(dom.node('board').childNodes.find(node => node.getAttribute('data-sec') === 'others' && shownWords(node).includes(EN.pgOthers)))
  assert.equal(hasClassName(idleAgain, 'open'), true)
  // Stopped sessions keep their own closed fold; the first line's Stopped count opens it and brings it into view.
  const stopped = () => shelfOf(dom.node('board').childNodes.find(node => node.getAttribute('data-sec') === 'others' && shownWords(node).includes(EN.pgStopped)))
  assert.equal(hasClassName(stopped(), 'open'), false)
  dom.node('jump-run').click()
  dom.node('jump-stop').click()
  assert.equal(dom.node('shell').getAttribute('data-view'), 'all')
  assert.equal(hasClassName(stopped(), 'open'), true)
  assert.equal(stopped().scrolled, true)
  assert.ok(shownWords(stopped()).includes('Stopped plan'))
  // The Other work view opens its fold by itself.
  const fresh = await pageDom(await sourcePage(), redesignModel(), { width: 1280 })
  fresh.node('view-others').click()
  const othersFold = () => shelfOf(fresh.node('board').childNodes.find(node => node.getAttribute('data-sec') === 'others' && shownWords(node).includes(EN.pgOthers)))
  assert.equal(hasClassName(othersFold(), 'open'), true)
  // Closed there by hand, it stays closed after the next poll.
  headOf(othersFold()).click()
  assert.equal(hasClassName(othersFold(), 'open'), false)
  const changed = redesignModel()
  changed.recent = [...changed.recent, { project: 'Alpha', agent: 'codex', title: 'Second finished plan', when: 'Today', questions: [] }]
  await fresh.redraw(changed)
  await fresh.settle()
  assert.equal(hasClassName(othersFold(), 'open'), false)
})

test('opening a view leaves the own-tasks filter as it was', async () => {
  const model = redesignModel()
  // Gemini's only work is the question; nothing of it is in Other work or on the Stopped shelf.
  model.stopped = []
  const storage = new Map([['agent-board.filter', 'gemini']])
  const dom = await pageDom(await sourcePage(), model, { width: 1280, storage })
  const pressed = () => dom.node('chips').querySelectorAll('[data-agent]').filter(node => node.getAttribute('aria-pressed') === 'true').map(node => node.getAttribute('data-agent'))
  // A filter kept from an earlier visit is shown as on, and the tab title counts what the page shows.
  assert.deepEqual(pressed(), ['gemini'])
  const shownNeeds = Number(dom.node('count-needs').textContent || 0)
  assert.equal(dom.title(), shownNeeds ? EN.pgTabTitle(shownNeeds) : 'Agent Board')
  for (const view of ['others', 'working', 'done', 'needs', 'all']) {
    dom.node(`view-${view}`).click()
    await dom.settle()
    assert.deepEqual(pressed(), ['gemini'], view)
    assert.equal(storage.get('agent-board.filter'), 'gemini', view)
  }
  // Next to an empty list, one press clears it.
  dom.node('view-others').click()
  await dom.settle()
  const others = dom.node('board').childNodes.find(node => node.getAttribute('data-sec') === 'others')
  assert.ok(shownWords(others).includes(EN.pgNoOthersFor(EN.agentNames.gemini)), shownWords(others))
  const clear = others.querySelectorAll('button').find(button => button.textContent === EN.clearFilters)
  assert.ok(clear)
  clear.click()
  await dom.settle()
  assert.deepEqual(pressed(), [])
  assert.equal(storage.has('agent-board.filter'), false)
})

test('a sent answer stops counting as waiting for you', async () => {
  const model = redesignModel()
  const ask = (agent, text, project) => ({ key: text, project, agent, task: 'Plan', text, answers: ['Yes'], kind: 'confirm', chip: 'Confirm', send: 'send', session: `${agent}-session`, fp: text, where: `in ${agent}`, canHide: true })
  model.asks = [ask('codex', 'Alpha question', 'Alpha'), ask('gemini', 'Beta question', 'Beta')]
  const html = await sourcePage()
  const dom = await pageDom(html, model, { width: 1280 })
  const badge = id => badgeOf(rowAgent(dom, id))?.textContent ?? ''
  assert.equal(dom.title(), EN.pgTabTitle(2))
  assert.deepEqual([badge('codex'), badge('gemini'), dom.node('count-needs').textContent], ['1', '1', '2'])
  assert.equal(projectCount(dom, 'Alpha'), '2')
  // Codex's answer is on its way: its card stays on the sheet with its line, but the person no longer waits for it.
  const sent = redesignModel()
  sent.asks = [{ ...model.asks[0], isSending: true }, model.asks[1]]
  await dom.redraw(sent)
  assert.equal(dom.title(), EN.pgTabTitle(1))
  assert.deepEqual([badge('codex'), badge('gemini'), dom.node('count-needs').textContent], ['', '1', '1'])
  assert.ok(shownWords(dom.node('needs')).includes('Alpha question'), 'the card stays')
  assert.equal(projectCount(dom, 'Alpha'), '1', 'the sent card leaves its project count; the project\'s open task stays')
  assert.equal(projectCount(dom, 'Beta'), '1')
  // Once every answer is sent nothing waits: the plain title, no number.
  const all = redesignModel()
  all.asks = model.asks.map(one => ({ ...one, isSending: true }))
  await dom.redraw(all)
  assert.equal(dom.title(), 'Agent Board')
  assert.equal(dom.node('count-needs').textContent, '')
  // A message that failed or timed out waits for the person again.
  for (const receipt of [{ id: 'm1', status: 'rejected', reply: '' }, { id: 'm2', status: 'uncertain', error: 'TIMEOUT', reply: '' }]) {
    const failed = redesignModel()
    failed.asks = [{ ...model.asks[0], isSending: true, receipt }, model.asks[1]]
    await dom.redraw(failed)
    assert.equal(dom.title(), EN.pgTabTitle(2), receipt.status)
    assert.deepEqual([badge('codex'), badge('gemini'), dom.node('count-needs').textContent], ['1', '1', '2'], receipt.status)
  }
})

test('a filter or a view press keeps hidden-question and recent-action results beside their controls', async () => {
  const model = redesignModel()
  model.hidden = [{ key: 'hidden-demo', project: 'Alpha', agent: 'codex', task: 'Hidden plan', text: 'Hidden question' }]
  const dom = await pageDom(await sourcePage(), model, { post: async () => ({ ok: false, json: async () => ({ note: 'Synthetic refusal' }) }), width: 1280 })
  dom.node('view-needs').click()
  const show = dom.buttons().find(button => button.textContent === EN.showAgain)
  assert.equal(pageCard(show).getAttribute('data-card-key'), 'hidden-demo')
  show.click()
  assert.equal(pageCardResults(dom, 'hidden-demo')[0].textContent, EN.pressPending)
  await dom.settle()
  assert.equal(pageCardResults(dom, 'hidden-demo')[0].textContent, 'Synthetic refusal')
  await dom.redraw({ ...model, warning: 'Synthetic warning' })
  assert.equal(pageCardResults(dom, 'hidden-demo')[0].textContent, 'Synthetic refusal')
  dom.node('view-done').click()
  // A view press changes only what is shown: the hidden question's result is still there.
  assert.equal(pageCardResults(dom, 'hidden-demo')[0].textContent, 'Synthetic refusal')
  const archive = dom.buttons().find(button => button.textContent === EN.archiveNow)
  assert.equal(pageCard(archive).getAttribute('data-card-key'), 'recent')
  archive.click()
  assert.equal(pageCardResults(dom, 'recent')[0].textContent, EN.pressPending)
  await dom.settle()
  assert.equal(pageCardResults(dom, 'recent')[0].textContent, 'Synthetic refusal')
  assert.equal(dom.node('note').textContent, '')
})

test("one press on an agent shows only that agent's work, and a refresh keeps its draft and open rows", async () => {
  const { board, model, html } = await groupedPage()
  try {
    const dom = await pageDom(html, model, { width: 1280 })
    rowAgent(dom, 'codex').click()
    await dom.flush()
    const needs = shownWords(dom.node('needs'))
    assert.ok(needs.includes('Blue or green?') && !needs.includes('Short or detailed?'), needs)
    assert.equal(sideAgent(dom, 'codex').getAttribute('aria-pressed'), 'true')
    const write = dom.allButtons().find(button => button.textContent === EN.pgWriteOwn)
    assert.ok(write)
    write.click()
    const box = dom.boxes()[0]
    assert.ok(box)
    box.value = 'Keep this draft across refresh'
    const row = dom.node('board').querySelectorAll('[data-k]').find(one => String(one.className ?? '').split(' ').includes('row'))
    const press = row.querySelector('button')
    assert.ok(press)
    press.click()
    const expanded = press.getAttribute('aria-expanded')
    // A poll that changes only the clock redraws nothing.
    const quiet = structuredClone(model)
    quiet.view.now += 5_000
    const boardWrites = dom.node('board').textWrites
    await dom.redraw(quiet)
    await dom.settle()
    assert.equal(dom.node('board').textWrites, boardWrites, 'a poll that changes only the clock does not redraw the board')
    // A real change redraws, and the filter, the draft and the open row stay.
    const changed = structuredClone(model)
    changed.view.versions = { ...changed.view.versions, package: '99.0.0' }
    await dom.redraw(changed)
    await dom.settle()
    assert.ok(dom.node('versions').textContent.includes('99.0.0'))
    assert.ok(dom.node('board').textWrites > boardWrites, 'a real change redraws the board')
    assert.equal(rowAgent(dom, 'codex').getAttribute('aria-pressed'), 'true')
    assert.equal(dom.boxes()[0]?.value, 'Keep this draft across refresh')
    assert.equal(dom.node('board').querySelectorAll('[data-k]').find(one => one.getAttribute('data-k') === row.getAttribute('data-k'))?.querySelector('button').getAttribute('aria-expanded'), expanded)
  } finally { await board.close() }
})

test('the sidebar and the theme button keep working while the board is unreachable', async () => {
  const html = redesignPage()
  const model = redesignModel()
  let isOffline = false
  const dom = await pageDom(html, model, { width: 1280, getBoard: async () => {
    if (isOffline) throw Error('Synthetic offline')
    return { ok: true, json: async () => ({ model, now: 1 }) }
  } })
  isOffline = true
  await dom.redraw(model)
  await dom.settle()
  assert.ok(dom.node('offline').textContent.includes("Can't reach the board"))
  // Every view, agent and project button works on what is already drawn, and none sends anything.
  const buttons = [...['all', 'needs', 'working', 'others', 'done'].map(name => dom.node(`view-${name}`)), ...dom.node('side-agents').querySelectorAll('button'), ...dom.node('side-projects').querySelectorAll('button')]
  assert.ok(buttons.length >= 9)
  for (const node of buttons) assert.ok(!node.disabled && node.getAttribute('data-local') !== null, node.getAttribute('id') ?? node.getAttribute('data-agent') ?? node.getAttribute('data-project'))
  sideProject(dom, 'Beta').click()
  assert.ok(shownWords(dom.node('needs')).includes('Beta question'))
  assert.ok(!shownWords(dom.node('needs')).includes('Alpha question'))
  dom.node('view-needs').click()
  assert.equal(dom.node('shell').getAttribute('data-view'), 'needs')
  assert.equal(dom.requests.length, 0)
  const theme = themeDom(html)
  theme.pick('dark')
  assert.equal(theme.attributes['data-theme'], 'dark')
})

test('the page uses ink for actions and amber only for what needs you', async () => {
  const html = await sourcePage()
  const rules = cssRules(html)
  const using = token => rules.filter(([, body]) => body.includes(`var(--${token}`)).map(([selector]) => selector).sort()
  // Ink is the action colour: a primary button is ink on the page colour, and the roles are tokens.
  assert.ok(html.includes('--act:var(--ink)') && html.includes('--on-act:var(--surface)') && html.includes('--btn-line:'))
  const primary = rules.find(([selector]) => selector === 'button.primary')[1]
  assert.ok(primary.includes('var(--act)') && primary.includes('var(--on-act)'), primary)
  // Amber marks only what needs the person: the badge, the Needs you flag and tab, the waiting words, the Needs you view, a progress-bar cell for a step that waits on the person (#1085),
  // and on the first line the Needs you count and the stale pill that asks for a refresh (#1023).
  assert.deepEqual(using('waiting'), ['.badge', '.flag', '.pbar .c-w', '.pbar.cont u.c-w', '.pulse-bar .p-need', '.pulse-bar .sync-btn.is-stale', '.s-n.hot,.side .badge', '.s-waiting,.k-confirm,.k-choose,.n-waiting', '.v-needs>svg.i'].sort())
  // The blue accent is on the live page only when the person picks the Blue progress-bar style (#1085), and on its swatch in the look menu.
  assert.deepEqual(using('accent'), ['[data-bar="blue"] .pbar .c-x,[data-bar="blue"] .pbar .c-c,[data-bar="blue"] .pbar.cont b,[data-bar="blue"] .pbar.cont u.c-c,[data-sw="blue"] .sw .c-x,[data-sw="blue"] .sw .c-c'], 'the blue accent is only the Blue bar style')
  // The question card's send arrow is an action, so it is ink on the page colour, like a primary button (#1107).
  const arrow = rules.find(([selector]) => selector === '.answers button.answer-send')[1]
  assert.ok(arrow.includes('var(--act)') && arrow.includes('var(--on-act)'), arrow)
  // Green is for what is alive, red for what is wrong, and a finished task is muted.
  assert.ok(html.includes('--alive:var(--done)'))
  // A progress-bar cell for a step that runs (CI, handed over) is alive too (#1085).
  assert.deepEqual(using('alive'), ['.chip.working::after', '.chip[data-presence="open"]::after,.chip[data-presence="connected"]::after', '.pbar .c-r', '.pbar.cont u.c-r', '.s-agent.working .ag::after', '.s-agent[data-presence="open"] .ag::after,.s-agent[data-presence="connected"] .ag::after', '.s-running', '.v-working>svg.i'].sort())
  for (const selector of ['#offline', '.t-alert', '.badge.bad', '.s-blocked']) assert.ok(using('alert').includes(selector), selector)
  assert.ok(rules.some(([selector, body]) => selector.includes('.s-done') && body.includes('var(--muted)')))
})

test('buttons keep desktop size in a narrow window with a mouse', async () => {
  const html = await sourcePage()
  // A finger, not the width, decides the size of a target: only the touch query sets the bigger sizes.
  const touch = mediaBlocks(html, '(pointer:coarse)').join('\n')
  assert.match(touch, /\.answers button[^{]*\{[^}]*min-height:48px/)
  assert.match(touch, /\.icon-btn\{[^}]*(?:width|min-height):44px/)
  assert.match(touch, /\.s-item[^{]*\{[^}]*min-height:44px|\.s-item\{min-height:44px/)
  for (const query of ['(max-width:640px)', '(max-width:600px)', '(max-width:559px)', '(min-width:560px)', '(min-width:800px)']) {
    // (The rail's icons are 44px for everyone, so the rail rules are left out of the check.)
    for (const block of mediaBlocks(html, query)) assert.doesNotMatch(block.split('\n').filter(line => !line.includes('[data-rail="1"]')).join('\n'), /min-height:(?:44|48)px|height:44px/, `${query} sets no touch target size`)
  }
  // At 640px and below the width block changes layout only.
  const narrow = mediaBlocks(html, '(max-width:640px)').join('\n')
  assert.ok(narrow.includes('.col{padding-left') && !/\.btn|\.answers button/.test(narrow))
})

test('Close the board uses the quiet button look, the page hit size, and room for its name (#1145)', () => {
  const html = redesignPage()
  // Settings' footer button shares the rule (#1163), so the selector may be a list.
  const rule = html.match(/(?:^|[}\s])\.pfoot #close(?:,\.pfoot #settings-toggle)?\{([^}]*)\}/)[1]
  assert.match(rule, /(?:^|;)width:auto(?:;|$)/)
  assert.match(rule, /min-width:var\(--hit\)/)
  assert.match(rule, /(?:^|;)height:var\(--hit\)/)
  const touch = mediaBlocks(html, '(pointer:coarse)').join('\n')
  assert.match(touch, /\.pfoot #close(?:,[^{}]*)?\{[^}]*height:48px;[^}]*min-width:48px/)
  assert.doesNotMatch(touch, /\.pfoot #close(?:,[^{}]*)?\{(?:[^}]*;)?width:48px/)
  assert.match(html, /\.icon-btn\{[^}]*background:transparent;[^}]*color:var\(--muted\)/)
})

test('the sidebar version line is quiet', () => {
  const html = redesignPage()
  // The version line takes the smallest size and a colour fainter than the muted one, in both themes (the colour mixes tokens).
  const ver = html.match(/\.ver-link\{([^}]*)\}/)[1]
  assert.match(ver, /font-size:var\(--text-xs\)/)
  assert.match(ver, /color:color-mix\(in srgb,var\(--muted\) \d+%,var\(--surface\)\)/)
  // The GitHub mark is a filled shape, drawn at the page's icon size so it reads at a glance.
  assert.match(html, /\.ver-link svg\.i\{width:16px;height:16px;fill:currentColor;stroke:none\}/)
})

test('the page footer has no web-chat or clipboard button and Close the board is a red power sign named in every language (#1145)', async () => {
  const { servePage } = await sourceBoard()
  for (const words of [EN, ZH_TW, ZH_CN]) {
    for (const isLan of [false, true]) {
      const html = servePage(words, 'synthetic', isLan)
      const foot = html.match(/<footer class="pfoot"[\s\S]*?<\/footer>/)?.[0]
      assert.ok(foot)
      for (const id of ['connect-web-chat', 'import-clipboard']) assert.ok(!foot.includes(`id="${id}"`))
      const close = foot.match(/<button\b([^>]*\bid="close"[^>]*)>([\s\S]*?)<\/button>/)
      assert.ok(close)
      assert.match(close[1], /\btype="button"/)
      assert.match(close[1], /\bclass="icon-btn"/)
      assert.match(close[1], /\bdata-static\b/)
      // The button shows only a power sign, so its name is what a screen reader says and the tooltip.
      assert.ok(close[1].includes(`aria-label="${words.serveClose}"`) && close[1].includes(`title="${words.serveClose}"`))
      assert.match(close[2], /^<svg class="i"[^>]*aria-hidden="true"><path d="M8 1\.5v6M[^"]+"\/><\/svg>$/)
    }
  }
  const css = servePage(EN, 'synthetic', false)
  assert.match(css, /\.pfoot #close\{[^}]*color:var\(--alert\)/)
  assert.match(css, /\.pfoot #close:hover\{[^}]*color:var\(--alert\)/)
})

test('a row whose title is its current step shows the step once', async () => {
  const text = [
    groupedBlock('48800001', 'codex', 'ended', 'shared-repo', 'Run tests', ['- [~] Run tests']),
    groupedBlock('48800002', 'codex', 'ended', 'shared-repo', 'Build the page', ['- [~] Run tests']),
  ].join('\n')
  const dom = await pageDom(await sourcePage('en'), await sourceModel(text, groupedNow))
  const rows = pressWalk(dom.node('board')).filter(node => node.tag === 'li' && pressWalk(node).some(one => one.className === 'r-title'))
  const metaOf = title => pressWalk(rows.find(row => pressWalk(row).some(one => one.className === 'r-title' && one.textContent === title))).filter(one => one.className === 'r-meta').flatMap(pressWalk).map(one => one.textContent ?? '').join(' ')
  assert.doesNotMatch(metaOf('Run tests'), /Run tests/)
  assert.match(metaOf('Build the page'), /Run tests/)
})

test('the sidebar folds to a rail at the docked width', async () => {
  const html = await sourcePage()
  const { board, model } = await groupedPage()
  try {
    const storage = new Map()
    const dom = await pageDom(html, model, { width: 1280, storage })
    const shell = dom.node('shell')
    const toggle = dom.node('side-toggle')
    const foot = dom.node('pfoot')
    // Wide: the full sidebar, with the footer at its foot.
    assert.equal(shell.getAttribute('data-rail'), '')
    assert.equal(toggle.getAttribute('aria-expanded'), 'true')
    assert.equal(toggle.getAttribute('aria-label'), EN.pgSideFold)
    assert.equal(foot.parentNode, dom.node('side-foot'))
    // Docked (560 to 799px): a rail of icons, the footer under the work; the toggle offers to expand.
    dom.resize(700)
    assert.equal(shell.getAttribute('data-rail'), '1')
    assert.equal(toggle.getAttribute('aria-expanded'), 'false')
    assert.equal(toggle.getAttribute('aria-label'), EN.pgSideOpen)
    assert.equal(foot.parentNode, dom.node('main'))
    // The icons keep their names for a pointer and a screen reader.
    assert.ok(sideAgent(dom, 'codex').getAttribute('title').startsWith(EN.agentNames.codex))
    // Pressing the toggle unfolds it at that width and remembers it; again folds it.
    toggle.click()
    assert.equal(shell.getAttribute('data-rail'), '')
    assert.equal(storage.get('agent-board.side'), 'full')
    assert.equal(foot.parentNode, dom.node('side-foot'))
    toggle.click()
    assert.equal(shell.getAttribute('data-rail'), '1')
    assert.equal(storage.get('agent-board.side'), 'rail')
    // Under 560px there is no sidebar: the icon row and the footer under the work.
    dom.resize(400)
    assert.equal(shell.getAttribute('data-rail'), '')
    assert.equal(foot.parentNode, dom.node('main'))
    // A saved fold is used on the next visit, at any width from 560px.
    const next = await pageDom(html, model, { width: 1280, storage })
    assert.equal(next.node('shell').getAttribute('data-rail'), '1')
    // The rail is a narrow column; the grid follows the fold.
    assert.ok(html.includes('.shell[data-rail="1"]{grid-template-columns:64px minmax(0,1fr)}'))
    assert.ok(html.includes('grid-template-columns:232px minmax(0,1fr)'))
  } finally { await board.close() }
})

test('under 560 px the sidebar opens as a drawer from the button at the top left', async () => {
  const { board, model, html } = await groupedPage()
  try {
    // The button sits at the top left of the header, before the heading, labelled with the sidebar's own words, and says whether the drawer is open.
    assert.match(html, /<button[^>]*id="drawer-btn"[^>]*aria-expanded="false"[^>]*aria-controls="side"/)
    const topbar = html.slice(html.indexOf('<header class="head"'), html.indexOf('</header>'))
    assert.ok(topbar.indexOf('id="drawer-btn"') < topbar.indexOf('class="brand"'), 'the button is at the top left, before the heading')
    assert.ok(topbar.includes(EN.sideTitle), 'the button is labelled with the sidebar title')
    // The drawer is the same aside the wide page shows, with a backdrop behind it and a Close button at its top.
    assert.ok(html.includes('<aside class="side" id="side"'), 'the drawer is the sidebar itself')
    assert.ok(html.includes('id="drawer-backdrop"'), 'there is a backdrop')
    assert.ok(html.includes('id="drawer-close"'), 'there is a Close button')
    // Reduced motion removes transitions so the drawer opens and closes immediately.
    const reduced = mediaBlocks(html, '(prefers-reduced-motion:reduce)').join('\n')
    assert.ok(reduced.includes('transition:none!important'), 'reduced motion disables transitions')
    const dom = await pageDom(html, model, { width: 400 })
    const shell = dom.node('shell')
    const btn = dom.node('drawer-btn')
    const side = dom.node('side')
    // Shut at first: the sidebar is off screen and out of the tab order, the footer under the work.
    assert.equal(shell.getAttribute('data-drawer'), '')
    assert.equal(btn.getAttribute('aria-expanded'), 'false')
    assert.equal(side.inert, true)
    assert.equal(dom.node('pfoot').parentNode, dom.node('main'))
    // The button opens it: focus moves inside, and the footer moves to the foot of the drawer.
    btn.click()
    assert.equal(shell.getAttribute('data-drawer'), '1')
    assert.equal(btn.getAttribute('aria-expanded'), 'true')
    assert.equal(side.inert, false)
    assert.equal(dom.active(), dom.node('drawer-close'))
    assert.equal(dom.node('pfoot').parentNode, dom.node('side-foot'))
    // The drawer shows the same views, agents and projects as the wide sidebar, with the same counts.
    assert.equal(dom.node('count-needs').textContent, String(model.view.needs.n))
    assert.deepEqual(dom.node('side-agents').querySelectorAll('[data-agent]').map(node => node.getAttribute('data-agent')), ['codex', 'gemini', 'cursor'])
    assert.deepEqual(dom.node('side-projects').querySelectorAll('[data-project]').map(node => node.getAttribute('data-project')), ['client-repo', 'deep-project', 'docs-repo', 'shared-repo'])
    // The button again shuts it, and focus goes back to the button.
    btn.click()
    assert.equal(shell.getAttribute('data-drawer'), '')
    assert.equal(btn.getAttribute('aria-expanded'), 'false')
    assert.equal(side.inert, true)
    assert.equal(dom.active(), btn)
    assert.equal(dom.node('pfoot').parentNode, dom.node('main'))
  } finally { await board.close() }
})

test('a pick in the drawer filters the board and closes the drawer', async () => {
  const { board, model, html } = await groupedPage()
  try {
    // A view pick applies and closes the drawer, and focus goes back to the button.
    const views = await pageDom(html, model, { width: 400 })
    views.node('drawer-btn').click()
    assert.equal(views.node('shell').getAttribute('data-drawer'), '1')
    views.node('view-needs').click()
    assert.equal(views.node('shell').getAttribute('data-view'), 'needs')
    assert.equal(views.node('view-needs').getAttribute('aria-pressed'), 'true')
    assert.equal(views.node('shell').getAttribute('data-drawer'), '')
    assert.equal(views.active(), views.node('drawer-btn'))
    // An agent pick does the same, and the chips on the page show it.
    const agents = await pageDom(html, model, { width: 400 })
    agents.node('drawer-btn').click()
    sideAgent(agents, 'codex').click()
    assert.equal(sideAgent(agents, 'codex').getAttribute('aria-pressed'), 'true')
    assert.equal(rowAgent(agents, 'codex').getAttribute('aria-pressed'), 'true')
    assert.equal(agents.node('shell').getAttribute('data-drawer'), '')
    assert.equal(agents.active(), agents.node('drawer-btn'))
    // A project pick does the same.
    const projects = await pageDom(html, model, { width: 400 })
    projects.node('drawer-btn').click()
    const docs = projects.node('side-projects').querySelectorAll('[data-project]').find(node => node.getAttribute('data-project') === 'docs-repo')
    docs.click()
    assert.equal(docs.getAttribute('aria-pressed'), 'true')
    assert.equal(projects.node('shell').getAttribute('data-drawer'), '')
    assert.equal(projects.active(), projects.node('drawer-btn'))
  } finally { await board.close() }
})

test('Esc and the backdrop close the drawer and focus goes back to its button', async () => {
  const { board, model, html } = await groupedPage()
  try {
    const dom = await pageDom(html, model, { width: 400 })
    const shell = dom.node('shell')
    const btn = dom.node('drawer-btn')
    // Esc closes it and focus goes back to the button.
    btn.click()
    assert.equal(shell.getAttribute('data-drawer'), '1')
    dom.key({ key: 'Escape' })
    assert.equal(shell.getAttribute('data-drawer'), '')
    assert.equal(dom.active(), btn)
    // The backdrop does the same.
    btn.click()
    dom.node('drawer-backdrop').click()
    assert.equal(shell.getAttribute('data-drawer'), '')
    assert.equal(dom.active(), btn)
    // The Close button does the same.
    btn.click()
    dom.node('drawer-close').click()
    assert.equal(shell.getAttribute('data-drawer'), '')
    assert.equal(dom.active(), btn)
    // Tab stays inside: from the last control it wraps to the first, and back again; #side-search neither wraps nor traps Tab.
    btn.click()
    assert.equal(dom.active(), dom.node('drawer-close'))
    const search = dom.node('side-search')
    assert.ok(search)
    search.focus()
    let searchTabPrevented = false
    dom.key({ key: 'Tab', preventDefault: () => { searchTabPrevented = true } })
    assert.equal(searchTabPrevented, false)
    assert.equal(dom.active(), search)
    let searchShiftPrevented = false
    dom.key({ key: 'Tab', shiftKey: true, preventDefault: () => { searchShiftPrevented = true } })
    assert.equal(searchShiftPrevented, false)
    assert.equal(dom.active(), search)
    const last = dom.node('side-projects').querySelectorAll('[data-project]').at(-1)
    last.focus()
    dom.key({ key: 'Tab' })
    assert.equal(dom.active(), dom.node('drawer-close'))
    dom.key({ key: 'Tab', shiftKey: true })
    assert.equal(dom.active(), last)
    // Settings opened from inside the drawer owns Tab and Esc until it closes; the drawer stays open behind it.
    dom.node('settings-toggle').click()
    assert.equal(dom.node('settings').hidden, false)
    assert.equal(shell.getAttribute('data-drawer'), '1')
    assert.equal(dom.active(), dom.node('settings-close'))
    let prevented = false
    dom.key({ key: 'Tab', preventDefault: () => { prevented = true } })
    assert.equal(prevented, false, 'Tab advances inside Settings instead of wrapping the inert drawer')
    dom.key({ key: 'Escape', preventDefault() {} })
    assert.equal(dom.node('settings').hidden, true)
    assert.equal(shell.getAttribute('data-drawer'), '1')
    assert.equal(dom.active(), dom.node('settings-toggle'))
    dom.key({ key: 'Escape' })
    assert.equal(shell.getAttribute('data-drawer'), '')
    assert.equal(dom.active(), btn)
    // Closing the board from inside the drawer clears the drawer, backdrop state and scroll lock.
    const closer = await pageDom(html, model, { width: 400, post: () => ({ ok: true, json: async () => ({ ok: true }) }) })
    closer.node('drawer-btn').click()
    assert.equal(closer.node('shell').getAttribute('data-drawer'), '1')
    assert.equal(closer.body.style.overflow, 'hidden')
    closer.node('close').click()
    await closer.settle()
    assert.equal(closer.node('shell').getAttribute('data-drawer'), '')
    assert.equal(closer.body.style.overflow, '')
    assert.equal(closer.node('side').hidden, true)
    // A newer page taking over clears an open drawer too.
    let isMoved = false
    const moved = await pageDom(html, model, { width: 400, currentBoard: () => isMoved ? { moved: true } : {} })
    moved.node('drawer-btn').click()
    assert.equal(moved.node('shell').getAttribute('data-drawer'), '1')
    assert.equal(moved.body.style.overflow, 'hidden')
    isMoved = true
    await moved.redraw(model)
    await moved.settle()
    assert.equal(moved.node('shell').getAttribute('data-drawer'), '')
    assert.equal(moved.body.style.overflow, '')
    assert.equal(moved.node('side').hidden, true)
  } finally { await board.close() }
})

test('from 560 px up the sidebar shows as before and there is no drawer button', async () => {
  const html = await sourcePage()
  const { board, model } = await groupedPage()
  try {
    // From 560px the sidebar shows (a rail of icons first, 232px from 800px) and the header, with its drawer button, gives way.
    const wide = mediaBlocks(html, '(min-width:560px)').join('\n')
    assert.ok(wide.includes('.side{display:flex'), 'the sidebar shows from 560px')
    assert.ok(wide.includes('.head,.agents-in{display:none}'), 'the header and its drawer button give way to the sidebar')
    // The drawer rules live below 560px only, hiding the offscreen sidebar from screen readers and pointer clicks when shut.
    const narrow = mediaBlocks(html, '(max-width:559px)').join('\n')
    assert.ok(narrow.includes('.shell[data-drawer="1"] .side{transform:none'), 'the drawer slides in below 560px')
    assert.ok(narrow.includes('visibility:hidden'), 'the shut drawer stays hidden from screen readers and visible queries')
    assert.ok(narrow.includes('.drawer-backdrop'), 'the backdrop is a narrow-window rule')
    // At 560px and at 1280px the drawer never opens: the button does nothing and the sidebar stays live.
    for (const width of [560, 1280]) {
      const dom = await pageDom(html, model, { width })
      const shell = dom.node('shell')
      dom.node('drawer-btn').click()
      assert.equal(shell.getAttribute('data-drawer'), '', `no drawer at ${width}px`)
      assert.equal(dom.node('drawer-btn').getAttribute('aria-expanded'), 'false', `the button stays shut at ${width}px`)
      assert.equal(dom.node('side').inert, false, `the sidebar stays live at ${width}px`)
    }
    // A resize from narrow to wide shuts a drawer left open.
    const dom = await pageDom(html, model, { width: 400 })
    dom.node('drawer-btn').click()
    assert.equal(dom.node('shell').getAttribute('data-drawer'), '1')
    dom.resize(700)
    assert.equal(dom.node('shell').getAttribute('data-drawer'), '')
    assert.equal(dom.node('side').inert, false)
    assert.equal(dom.node('pfoot').parentNode, dom.node('main'))
  } finally { await board.close() }
})

test('the footer links to the project', async () => {
  const html = await sourcePage()
  const link = html.match(/<a class="ver-link"[^>]*>/)[0]
  assert.match(link, /href="https:\/\/github\.com\/WenyuChiou\/agent-board"/)
  assert.match(link, /target="_blank"/)
  assert.match(link, /rel="noopener"/)
  assert.ok(link.includes(`title="${EN.pgGithub}"`))
  // The footer reads "<GitHub mark> v<version>": the mark stands for the word, the version is filled in by the page, and Close the board stays once.
  const footer = html.slice(html.indexOf('<footer class="pfoot"'), html.indexOf('</footer>'))
  assert.match(footer, /<svg class="i" viewBox="0 0 16 16" role="img" aria-label="GitHub"><path d="M8 0c[^"]+"\/><\/svg><span id="versions"><\/span><\/a>/)
  assert.ok(!footer.includes('>GitHub<'))
  assert.equal(html.split('id="close"').length - 1, 1)
  const { board, model } = await groupedPage()
  try {
    const dom = await pageDom(html, model)
    assert.equal(dom.node('versions').textContent, EN.pgVersion(model.view.versions.board))
    assert.match(dom.node('versions').textContent, /^v\d/)
    const apart = structuredClone(model)
    apart.view.versions.package = '99.0.0'
    await dom.redraw(apart)
    assert.equal(dom.node('versions').textContent, EN.pgVersions(model.view.versions.board, '99.0.0'))
  } finally { await board.close() }
  for (const words of [ZH_TW, ZH_CN]) {
    assert.notEqual(words.pgGithub, EN.pgGithub)
    assert.ok(words.pgGithub.includes('Agent Board') && words.pgGithub.includes('GitHub'))
    assert.equal(words.pgVersion('1.2.3'), 'v1.2.3')
  }
})

test('offline notices and board warnings use the alert contrast colours', async () => {
  const html = await sourcePage()
  const model = { ...redesignModel(), warning: 'Synthetic warning' }
  const dom = await pageDom(html, model)
  assert.equal(descendants(dom.node('board')).find(node => node.textContent === model.warning).className, 't-alert')
  const offline = html.match(/#offline:not\(:empty\)\{([^}]+)\}/)[1]
  assert.ok(offline.includes('background:color-mix(in srgb,var(--alert) 9%,var(--ground))'))
  assert.ok(offline.includes('border-color:color-mix(in srgb,var(--alert) 35%,var(--line))'))
  assert.match(html, /\.t-alert\{color:var\(--alert\)\}/)
  assert.match(html, /\.s-blocked\{color:var\(--alert\)\}/)
})

test('L2 page: a step circle either ticks the step or does not look clickable', async () => {
  const html = redesignPage()
  const model = redesignModel()
  const row = model.groups[0].rows[0]
  row.steps = ['done', 'doing', 'todo'].map(status => ({ status, text: `Synthetic ${status}`, note: '', isCurrent: status === 'doing' }))
  row.total = 3
  row.done = 1
  const dom = await pageDom(html, model)
  // The step marks only; a card's line after a copy carries a check mark of its own.
  const marks = descendants(dom.node('board')).filter(node => node.className?.startsWith('mk s-'))
  assert.equal(marks.length, 3)
  for (const mark of marks) {
    assert.equal(mark.tag, 'span')
    assert.equal(mark.getAttribute('role'), null)
    assert.equal(mark.getAttribute('tabindex'), null)
    assert.equal(mark.events.click, undefined)
    assert.equal(mark.onclick, undefined)
    assert.notEqual(mark.textContent, '\u25cb')
  }
  assert.deepEqual(marks.map(mark => mark.textContent), ['\u2713', '\u25b8', '\u2022'])
  for (const [page, selector] of [[html, /\.steps \.mk\s*\{([^}]*)\}/g]]) {
    const rules = [...page.matchAll(selector)].map(match => match[1])
    assert.ok(rules.length > 0)
    for (const rule of rules) {
      assert.doesNotMatch(rule, /(?:^|;)\s*border(?:-[\w-]+)?\s*:/i)
      assert.doesNotMatch(rule, /cursor\s*:\s*pointer/i)
      assert.doesNotMatch(rule, /(?:^|;)\s*background(?:-[\w-]+)?\s*:/i)
    }
    // The page gives the mark its own 22px column in the step's row and centres it; it takes no border, background or pointer.
    assert.match(page, /\.steps li\{[^}]*grid-template-columns:[^;}]*\b22px\b/)
    assert.ok(rules.some(rule => /text-align\s*:\s*center/.test(rule)))
  }
  assert.ok(!html.includes('class="legend"'))
  assert.ok(!html.includes('\u25cb'))
})

test('a watch view that captured a question before progress.md was locked says files may have changed', () => {
  const ran = chatRun(['--watch'], {
    inspect: questionFiles,
    preload: questionFault(`let isHeld = false
const read = fs.readFileSync
fs.readFileSync = (file, ...args) => {
  if (isHeld && file === path.join(__dirname, 'progress.md')) throw Object.assign(new Error('injected busy read'), { code: 'EBUSY' })
  return read(file, ...args)
}
// A terminal with no keys to read redraws; into a pipe the board is printed once.
Object.defineProperty(process.stdout, 'isTTY', { value: true })
const write = process.stdout.write.bind(process.stdout)
process.stdout.write = (chunk, ...args) => {
  const result = write(chunk, ...args)
  if (String(chunk).startsWith('\\u001b[?1049h')) return result
  if (isHeld) process.exit(1)
  isHeld = true
  return result
}
global.setInterval = callback => { callback(); return { unref() {} } }
`),
  })
  assert.equal(ran.status, 1, ran.stderr)
  // #921 queues the capture instead of writing it inside the view, so no
  // capture file exists yet when this run exits before the flush — but the
  // view did capture the question: the ledger it rewrote holds the record,
  // and the background flush lands the capture file on a run that does not
  // exit first (see the T1/T3 serve tests).
  const ledger = JSON.parse(ran.files['progress-questions.json'])
  assert.ok(ledger.records.some(record => record.words === 'Per-key limit — 100 or 300 a minute?'), JSON.stringify(ledger.records))
  assert.match(ran.stderr, /some changes may already be saved/)
  assert.doesNotMatch(ran.stderr, /nothing was changed/)
})

// Import the pure renderer so these regressions do not depend on a maintainer bundle rebuild.
const sourceBoard = async () => {
  const loader = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL?.startsWith(new URL('../hooks/', import.meta.url).href) && /^\.\.?\//.test(specifier) && !/\.[a-z]+$/i.test(specifier)) return nextResolve(`${specifier}.ts`, context)
      return nextResolve(specifier, context)
    },
  })
  try {
    const [board, view, parse, serve, questions, blocks, retention] = await Promise.all([import('../hooks/board.ts'), import('../hooks/view.ts'), import('../hooks/parse.ts'), import('../hooks/serve.ts'), import('../hooks/questions.ts'), import('../hooks/blocks.ts'), import('../hooks/retention.ts')])
    return { ...board, ...view, ...parse, ...serve, ...questions, ...retention, cutOffSpans: blocks.cutOffSpans, cutOffBlocks: blocks.cutOffBlocks, cutBlockLines: blocks.cutBlockLines }
  } finally { loader.deregister() }
}

const terminalWidth = text => [...text.replace(/\x1b\[[0-9;]*m/g, '')].reduce((sum, char) => sum + (/[\u{1100}-\u{115f}\u{2e80}-\u{a4cf}\u{ac00}-\u{d7a3}\u{f900}-\u{faff}\u{fe30}-\u{fe6f}\u{ff00}-\u{ff60}\u{ffe0}-\u{ffe6}\u{20000}-\u{3fffd}\p{Emoji_Presentation}]/u.test(char) ? 2 : 1), 0)

test('the terminal board keeps group headings, --all question shelves and the due badge within the width in en, zh-TW and zh-CN', async () => {
  const { boardText, boardScreen, emptyBoardState, buildView, parseProgress } = await sourceBoard()
  const now = Date.parse('2026-10-25T12:00:00Z')
  const project = `Synthetic basin ${'流域 planning ✅ '.repeat(18)}`
  const task = `Synthetic task ${'水庫 release schedule '.repeat(18)}`
  const source = `## ${project}\n### ${task}\n> due 10-27\n- [ ] ${'核對 compare totals '.repeat(18)}\n<!-- auto session=38300001 agent=codex state=working updated=2026-10-25T12:00:00Z -->\n### Working ${task}\n- [~] ${'✅計算 compare '.repeat(18)}\n<!-- /auto session=38300001 -->\n`
  for (const s of [EN, ZH_TW, ZH_CN]) {
    const parsed = buildView(parseProgress(source), [], null, now, 0, {}, s)
    assert.equal(parsed.due.length, 1, s.lang)
    assert.equal(parsed.groups.length, 1, 'a working group heading is rendered')
    const view = { ...parsed, reminder: [{ project, task, text: `Reminder ${task}`, note: task, when: '4 days' }], older: [{ project, task, text: `Older ${task}`, note: task, when: '8 days' }] }
    for (const width of [100, 160]) for (const isColor of [false, true]) {
      const text = boardText(view, [], s, { width, isColor, isIdleOpen: true })
      const screen = boardScreen(view, [], emptyBoardState, s, { width, isColor })
      for (const output of [text, screen]) {
        assert.ok(output.includes('Synthetic basin'), 'the project remains visible')
        assert.ok(output.includes('Synthetic task'), 'the task remains visible')
        assert.ok(output.includes('…'), 'long fixture content is actually cut')
        for (const line of output.split('\n')) assert.ok(terminalWidth(line) <= width, `${s.lang} / ${width}: ${terminalWidth(line)} columns: ${line}`)
      }
      assert.ok(text.includes('Reminder') && text.includes('Older'), 'both question shelves are rendered')
      const badge = `⚑ ${parsed.due[0].due.left}`
      const badgeLine = screen.split('\n').find(line => line.includes(badge))
      assert.ok(badgeLine?.includes('…'), `the complete due badge stays after the clipped status: ${screen}`)
    }
  }
})

// One finished task with no questions is still a report: the printed board must not say
// no agent has reported yet, while a board with nothing on it still names the setup command.
test('a finished task with no questions keeps the printed board from saying no agent has reported yet', async () => {
  const { boardText, buildView, parseProgress } = await sourceBoard()
  const now = Date.parse('2026-10-25T12:00:00Z')
  const source = `## demo\n<!-- auto session=38300001 agent=codex state=ended updated=${new Date(now - 3600000).toISOString()} -->\n### Finished\n- [x] Finished\n<!-- /auto session=38300001 -->\n`
  for (const s of [EN, ZH_TW, ZH_CN]) {
    const view = buildView(parseProgress(source), [], null, now, 0, {}, s)
    assert.deepEqual(view.recent.map(item => item.title), ['Finished'], s.lang)
    assert.equal(view.recent[0]?.questions?.length ?? 0, 0, s.lang)
    const text = boardText(view, [], s, { width: 80, isColor: false })
    assert.ok(!text.includes(s.empty), `${s.lang}: a finished task is not an empty board`)
    assert.ok(!text.includes(s.boardNoAgents), `${s.lang}: the setup line stays off a board an agent reported to`)
    const empty = boardText(buildView(parseProgress(''), [], null, now, 0, {}, s), [], s, { width: 80, isColor: false })
    assert.ok(empty.includes(s.empty), s.lang)
    assert.ok(empty.includes(s.boardNoAgents), `${s.lang}: a board with nothing on it still names the setup command`)
  }
})

// One grouped fixture test keeps its checker and the first-screen check together.
test('the synthetic big board has the shape of a heavy user\'s board', async t => {
  const { bigBoard, bigBoardNow, bigBoardFirstObserved } = await import('./fixtures/big-board.mjs')
  const { neverShown } = await import('./fixtures/never-shown.mjs')
  const { boardText, buildView, parseProgress } = await sourceBoard()
  const { emptyQuestions, observeQuestions } = await import('../hooks/questions.ts')
  const started = performance.now()
  const source = bigBoard(460)
  assert.ok(performance.now() - started < 2000, 'the generator finishes within two seconds')
  assert.equal(bigBoard(460), source)
  assert.notEqual(bigBoard(461), source)
  assert.doesNotMatch(source, /\r/)
  assert.ok(source.endsWith('\n'))
  assert.throws(() => bigBoard(-1), RangeError)
  const projects = parseProgress(source)
  const tasks = projects.flatMap(project => project.tasks)
  const questions = tasks.flatMap(task => task.steps.filter(step => step.status === 'waiting'))
  assert.equal(projects.length, 50)
  assert.equal(tasks.length, 300)
  assert.equal(tasks.filter(task => task.auto?.state === 'ended').length, 200)
  assert.equal(questions.length, 500)
  assert.deepEqual([...new Set(tasks.map(task => task.auto.agent))].sort(), ['claude', 'codex', 'cursor', 'gemini', 'grok', 'hermes', 'muse', 'opencode'])
  assert.equal(new Set(tasks.map(task => task.auto.session)).size, 300)
  assert.ok(projects.every(project => /^fixture-repo-\d-\d+$/.test(project.name)))
  assert.ok(projects.every(project => project.tasks[0].title.startsWith('Main session') && project.tasks[1].title.startsWith('Helper run')))
  assert.ok(tasks.filter(task => task.steps.some(step => step.text.length > 2000)).length >= 3)
  assert.equal(questions.filter(step => step.text === 'Should the repeated synthetic comparison use plan A?').length, 2)
  assert.match(source, /核對合成資料/)
  assert.match(source, /Compare synthetic totals/)
  assert.ok(tasks.some(task => task.steps.some(step => step.text.startsWith('{"event":"synthetic-turn"'))))
  // Ask age comes from first observation, never the writer's updated field.
  const ledger = observeQuestions(emptyQuestions(), projects, null, [], bigBoardFirstObserved).ledger
  assert.equal(ledger.records.length, 500)
  assert.ok(ledger.records.every(record => record.firstObserved === bigBoardFirstObserved))
  const view = buildView(projects, [], null, bigBoardNow, 0, {}, EN, [], {}, ledger)
  // Since #400 a stopped session's question is also listed under Older, once, so Older holds the
  // live sessions' older questions and every question of the 200 ended sessions.
  assert.equal(view.stoppedAsking, 400, 'each question of an ended session counts once on the stopped-sessions line')
  assert.equal(view.older.length, 500, 'Older lists the live sessions\' older questions and each stopped session\'s question once')

  const it = t.test.bind(t)
  await it('the never-shown check finds hashes, paths, session ids, raw JSON and long lines', () => {
    const uuid = '12345678-abcd-4000-8000-123456789abc'
    const samples = [
      ['hash', 'a'.repeat(40)], ['commit-id', 'abcdef0'], ['commit-id', 'ABCDEF012345'],
      ['path', 'C:\\synthetic\\repo-1'], ['path', 'C:/synthetic/repo-1'],
      ['path', '/Users/synthetic/repo-1'], ['path', '/home/synthetic/repo-1'],
      ['path', 'C:\\'], ['path', '/Users/'], ['path', '/home/'],
      ['session-id', uuid], ['session-id', 'session: abc12345'],
      ['session-id', 'session=12345678'], ['session-id', `session=${uuid}`],
      ['raw-json', '{"a":{"b":"quoted } brace and \\" quote"}}'],
      ['raw-json', '{\n  "synthetic": true\n}'], ['raw-json', '{}'],
      ['long-line', '中'.repeat(301)], ['long-line', '🧪'.repeat(301)],
    ]
    assert.deepEqual(samples.filter(([kind, sample]) => !neverShown(sample).some(one => one.kind === kind)), [], 'every unsafe sample is detected')
    const cases = [
      ['{"key":', ['raw-json']],
      ['○ 3 {"event":"synthetic-turn","session":"c13dc1a4-90bd-4000-8000-228bee76…', ['raw-json', 'session-id']],
      ['Total 1234567 bytes', []],
      ['Build 20261025', []],
      ['Epoch 1761393600000', []],
      ['deadbeef', []],
      ['defaced', []],
      ['This session: done', []],
      ['Session: Claude is working', []],
      ['Replace {} with null', []],
      ['{}', ['raw-json']],
      ['result:{}', ['raw-json']],
      ['session=short-id-460', []],
      ['session=s1', []],
      ['session: short', []],
      ['session=s', []],
      [`session=${'s'.repeat(65)}`, []],
      ['session=abcdef0', ['commit-id']],
      ['session=deadbeef', []],
      ['session=abc12345word', []],
      ['session=abc12345-extra', ['commit-id']],
      ['1'.repeat(40), ['hash']],
      ['a'.repeat(40), ['hash']],
    ]
    for (const [sample, kinds] of cases) assert.deepEqual(neverShown(sample).map(one => one.kind), kinds, sample)
    assert.deepEqual(neverShown(`session=${uuid}`), [{ kind: 'session-id', line: 1, column: 9, value: uuid }])
    assert.deepEqual(neverShown('session: abc12345'), [{ kind: 'session-id', line: 1, column: 10, value: 'abc12345' }])
    assert.deepEqual(neverShown('session=12345678'), [{ kind: 'session-id', line: 1, column: 9, value: '12345678' }])
    const clipped = 'c13dc1a4-90bd-4000-8000-228bee76…'
    assert.deepEqual(neverShown(`é🧪 ${clipped}`), [{ kind: 'session-id', line: 1, column: 4, value: clipped }])
    assert.deepEqual(neverShown('é🧪 {"key":'), [{ kind: 'raw-json', line: 1, column: 4, value: '{"key":' }])
    for (const root of ['C:\\', '/Users/', '/home/']) assert.deepEqual(neverShown(root), [{ kind: 'path', line: 1, column: 1, value: root }])
    assert.deepEqual(neverShown('Compare 42 reports\nabcdef\nnotabcdef0word\n../fixtures/board.md\n../home/synthetic\nhttps://example.test/home/synthetic\n{choose one}\n' + '中'.repeat(300)), [], 'ordinary text, short hex and relative links are allowed')
    assert.deepEqual(neverShown('../home/\n../Users/\nhttps://example.test/home/\nhttps://example.test/Users/'), [], 'root matching still excludes relative paths and URL components')
    assert.deepEqual(neverShown('session=\nsession: '), [], 'an empty session label does not consume the next line')
    const nested = neverShown('前言\r\n\x1b[31m{"a":{"b":"}"}}\x1b[0m')
    assert.deepEqual(nested, [{ kind: 'raw-json', line: 2, column: 1, value: '{"a":{"b":"}"}}' }])
    assert.deepEqual(neverShown('{broken "log\n{"valid":true}'), [{ kind: 'raw-json', line: 2, column: 1, value: '{"valid":true}' }])
    assert.deepEqual(neverShown('x'.repeat(300) + '\r\n'), [], 'CRLF is not a content character')
    const long = neverShown('\x1b[32m' + '🧪'.repeat(301) + '\x1b[0m\r\n')
    assert.equal(long.length, 1)
    assert.equal(long[0].kind, 'long-line')
    assert.deepEqual(neverShown('é🧪 abcdef0')[0], { kind: 'commit-id', line: 1, column: 4, value: 'abcdef0' })
  })
  await it('the terminal board\'s first screen of the big board shows nothing from the never-shown list', () => {
    // An 80-column, 24-row terminal at its default collapsed shelves. This does
    // not cover the browser, interactive navigation or installed host sessions.
    const screen = boardText(view, [], EN, { width: 80, isColor: false }).split('\n').slice(0, 24).join('\n')
    assert.equal(screen.split('\n').length, 24, 'the heavy fixture fills the first screen')
    assert.match(screen, /fixture-repo-/, 'real fixture project rows are drawn')
    assert.deepEqual(neverShown(screen), [])
  })
})

test('a step an agent wrote as a JSON record shows its text field or a plain line on every board surface', async () => {
  const { boardText, boardScreen, emptyBoardState, chatText, serveModel, buildView, parseProgress } = await sourceBoard()
  const now = Date.parse('2026-10-25T12:00:00Z')
  const id = 'c13dc1a4-90bd-4000-8000-228bee76aaaa'
  const record = `{"event":"synthetic-turn","session":"${id}","path":"C:\\synthetic\\repo","result":{"ok":true}}`
  const source = `## synthetic-repo
<!-- auto session=59800001 agent=codex state=waiting updated=${new Date(now - 60_000).toISOString()} -->
### Synthetic task
- [ ] ${record}
- [ ] {"event":"synthetic-turn","session":"${id.slice(0, 20)}
- [ ] {"text":"Choose the blue release","session":"${id}"}
- [ ] [{"event":"synthetic-turn"}]
- [ ] {choose one}
- [ ] [WIP] fix
<!-- /auto session=59800001 -->
`
  for (const s of [EN, ZH_TW, ZH_CN]) {
    const view = buildView(parseProgress(source), [], null, now, 0, {}, s)
    const row = view.groups[0].rows[0]
    assert.deepEqual(row.steps.map(step => step.text), [s.stepIsRecord, s.stepIsRecord, 'Choose the blue release', s.stepIsRecord, '{choose one}', '[WIP] fix'], s.lang)
    assert.equal(row.status, s.nextStep(s.stepIsRecord), 'the status line says the plain words too')
    const drawn = [
      boardText(view, [], s, { width: 80, isColor: false }),
      boardScreen(view, [], emptyBoardState, s, { width: 80, isColor: false }),
      chatText(view, [], [], s, '/home/synthetic', false),
      JSON.stringify(serveModel(view, [], s)),
    ]
    for (const text of drawn) {
      assert.doesNotMatch(text, /synthetic-turn|c13dc1a4/, `${s.lang}: no record is drawn`)
      assert.ok(text.includes(s.stepIsRecord), s.lang)
    }
    // The page's model is JSON by nature, so only the three plain-text surfaces go through the checker.
    for (const text of drawn.slice(0, 3)) assert.deepEqual(neverShown(text), [], s.lang)
  }
})

test('a hand-kept task\'s step that starts with a brace stays as the person wrote it', async () => {
  const { buildView, parseProgress } = await sourceBoard()
  const view = buildView(parseProgress('## mine\n### Typed task\n- [ ] {"note": "typed by me"}\n'), [], null, Date.parse('2026-10-25T12:00:00Z'), 0, {}, EN)
  const row = view.groups[0].rows[0]
  assert.deepEqual(row.steps.map(step => step.text), ['{"note": "typed by me"}'])
  assert.equal(row.next?.step, '{"note": "typed by me"}', 'a press on the step still matches the line in the file')
})

const groupedNow = Date.parse('2026-10-25T12:00:00Z')
const groupedBlock = (session, agent, state, project, title, steps, minutes = 5, dir = `C:/synthetic/${project}`, resume = '') => `## ${project}
<!-- auto session=${session} agent=${agent} state=${state} updated=${new Date(groupedNow - minutes * 60_000).toISOString()} dir=${encodeURIComponent(dir)}${resume ? ` resume=${resume}` : ''} -->
### ${title}
${steps.join('\n')}
<!-- /auto session=${session} -->
`
const groupedSource = () => [
  groupedBlock('47700001', 'codex', 'waiting', 'shared-repo', 'Choose the blue release', ['- [x] Compare', '- [?] Blue or green?', '- [ ] Publish'], 2, undefined, 'codexthread01'),
  groupedBlock('47700002', 'gemini', 'waiting', 'docs-repo', 'Choose the short guide', ['- [?] Short or detailed?', '- [ ] Edit'], 3),
  groupedBlock('47700003', 'cursor', 'working', 'client-repo', 'Unblock the client', ['- [!] Waiting for a fixture token', '- [ ] Continue'], 4),
  ...Array.from({ length: 14 }, (_, index) => groupedBlock(String(47700100 + index), 'codex', 'working', index === 13 ? 'deep-project' : 'shared-repo', `Codex open task ${index + 1}`, [`- [~] Work item ${index + 1}`], 5 + index)),
  groupedBlock('47700201', 'codex', 'ended', 'shared-repo', 'Codex stopped task', ['- [~] Last stopped step'], 120, undefined, 'codexthread02'),
  groupedBlock('47700202', 'codex', 'done', 'shared-repo', 'Codex weekly done task', ['- [x] Finished this week'], 180),
  '## quiet-project\n### Closed manual fixture\n- [x] Already complete\n',
].join('\n')

const groupedPage = async (source = groupedSource(), env = {}, now = groupedNow) => {
  const board = await page('', env, [], now)
  try {
    writeFileSync(board.path, source)
    const response = await board.call('GET', '/api/board?group=agent')
    assert.equal(response.status, 200, response.body)
    const model = response.json().model
    const html = (await board.call('GET', `/?t=${board.token}&group=agent`)).body
    return { board, model, html }
  } catch (error) { await board.close(); throw error }
}


test('Needs you keeps a bracketed question and reads the text from a JSON question', async () => {
  const source = [
    groupedBlock('49900001', 'codex', 'waiting', 'release-plan', 'Choose the deployment', ['- [?] [staging] Blue or green?']),
    groupedBlock('49900002', 'gemini', 'waiting', 'guide-plan', 'Choose the guide', ['- [?] {"text":"Short or detailed?"}']),
  ].join('\n')
  const { board, model, html } = await groupedPage(source)
  try {
    const dom = await pageDom(html, model)
    // The page opens on the Needs you sheet, with both questions on it as cards.
    const cards = dom.node('needs').querySelectorAll('[data-ref-key]')
    assert.equal(cards.length, 2)
    const questions = cards.map(card => pressWalk(card).find(node => node.className === 'q')?.textContent)
    assert.ok(questions.includes('[staging] Blue or green?'), JSON.stringify(questions))
    assert.ok(questions.includes('Short or detailed?'), JSON.stringify(questions))
    assert.ok(!questions.includes('Could not read this response'), JSON.stringify(questions))
  } finally { await board.close() }
})

test('the old agent address opens the default page', async () => {
  const board = await page()
  try {
    const plain = await board.call('GET', `/?t=${board.token}`)
    const old = await board.call('GET', `/?group=agent&t=${board.token}`)
    assert.equal(plain.status, 200)
    assert.equal(old.status, 200)
    // Each answer carries its own nonce; apart from that the two pages are the same markup.
    const strip = html => html.replace(/ nonce="[^"]*"/g, '')
    assert.notEqual(strip(plain.body), '')
    assert.equal(strip(old.body), strip(plain.body))
    for (const html of [plain.body, old.body]) {
      const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map(found => found[1])
      assert.ok(scripts.length > 0)
      for (const code of scripts) assert.ok(!code.includes('group=agent'), 'no script reads the old address parameter')
    }
  } finally { await board.close() }
})

test('the page of a grouped board draws each question once, copies an answer and keeps folders and commands off the phone page', async () => {
  const { board, model, html } = await groupedPage()
  try {
    assert.ok(model.view)
    assert.equal(model.view.needs.questions, 2)
    assert.equal(model.view.needs.stuck, 1)
    const dom = await pageDom(html, model, { copyAllowed: true })
    const drawn = dom.node('board').textContent
    for (const question of ['Blue or green?', 'Short or detailed?']) assert.equal(drawn.split(question).length - 1, 1, drawn)
    assert.ok(drawn.includes('Waiting for a fixture token'), drawn)
    // Working now draws each task with activity in the last half hour once.
    const working = pressWalk(dom.node('working-now')).filter(node => node.tag === 'li' && node.getAttribute('data-k') !== null)
    assert.ok(working.length > 0)
    assert.equal(working.length, model.view.working.length)
    assert.doesNotMatch(drawn, /\b(?:Send|Undo|Message (?:Codex|Gemini|Cursor))\b/)
    const ask = model.asks.find(one => one.text === 'Blue or green?')
    assert.ok(ask, drawn)
    selectAnswer(cardWithKey(dom, ask.key), 'Blue').click()
    await dom.settle()
    assert.ok(dom.copies.includes('Blue') || dom.copied.includes('Blue'))
    assert.deepEqual(dom.requests, [])

    const runtime = await sourceBoard()
    const view = runtime.buildView(runtime.parseProgress(groupedSource()), [], null, groupedNow, 0, {}, EN)
    const options = { now: groupedNow, repoOf: () => 'resolved repository', versions: { board: '1.2.3', package: null }, unreadable: ['codex'] }
    const lanModel = runtime.serveModel(view, [], EN, new Set(), true, undefined, false, options)
    const lanItems = [...lanModel.asks, ...lanModel.groups.flatMap(group => group.rows), ...lanModel.idle, ...lanModel.stopped, ...lanModel.reminder, ...lanModel.older, ...lanModel.finished, ...lanModel.recent]
    assert.ok(lanItems.length > 0)
    for (const item of lanItems) assert.equal('dir' in item, false)
    assert.ok(lanModel.view.agents.flatMap(agent => [...agent.open, ...agent.cards]).every(ref => ref.repo === 'resolved repository'))
    const rowsOf = model => [...model.groups.flatMap(group => group.rows), ...model.idle, ...model.stopped]
    const homeModel = runtime.serveModel(view, [], EN, new Set(), false, undefined, true, options)
    assert.ok(homeModel.asks.some(ask => ask.reopen), 'on the computer the same question carries its reopen command')
    assert.ok(rowsOf(homeModel).some(row => row.resume), 'on the computer a stopped task carries its resume command')
    assert.ok(rowsOf(homeModel).some(row => 'sessionId' in row))
    assert.ok(lanModel.asks.every(ask => ask.reopen === null))
    assert.ok(rowsOf(lanModel).every(row => row.resume === null))
    assert.ok(rowsOf(lanModel).every(row => !('sessionId' in row)))
    const lanDom = await pageDom(runtime.servePage(EN, 'synthetic', true), lanModel)
    assert.ok(!lanDom.node('board').textContent.includes('Copy resume command'))
    assert.ok(lanDom.node('agent-note').textContent.includes("Codex's progress file could not be read"))

    for (const words of [EN, ZH_TW, ZH_CN]) {
      const empty = runtime.serveModel(runtime.buildView([], [], null, groupedNow, 0, {}, words), [], words, new Set(), false, undefined, false, { ...options, unreadable: [] })
      const fresh = await pageDom(runtime.servePage(words, 'synthetic', false), empty)
      assert.equal(fresh.node('chips').childNodes.length, 0)
      assert.ok(fresh.node('board').textContent.includes(words.pgReady))
      // With nothing connected the empty board names no agent and tells how to start.
      assert.ok(fresh.node('board').textContent.includes(words.pgStartAny))
      // (The version label and the project's name on GitHub are the same in every language.)
      // The owner's tags AI, CLI and App stay as written in Chinese too (#1884): the page names no AI and marks CLI or App.
      // The setup command stays as typed in every language (#256).
      const labels = Object.entries(runtime.pageWords(words, true)).filter(([key]) => key.startsWith('pg') && key !== 'pgVersion').map(([, value]) => value).join(' ')
      if (words === EN) assert.doesNotMatch(labels, /\p{Script=Han}/u)
      else assert.doesNotMatch(labels.replaceAll('Agent Board', '').replaceAll('GitHub', '').replaceAll('Claude Code', '').replaceAll('Codex', '').replaceAll('npx @wenyuchiou/agent-board setup', '').replace(/\b(?:AI|CLI|App)\b/g, ''), /[A-Za-z]/)
    }
  } finally { await board.close() }
})

test('the page footer shows one version, or the board script and the package when they differ', async () => {
  const releases = RELEASED.map(entry => entry.version).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
  const boardVersion = releases.at(-1)
  const one = await groupedPage()
  try {
    const dom = await pageDom(one.html, one.model)
    assert.equal(dom.node('versions').textContent, `v${boardVersion}`)
    const same = structuredClone(one.model)
    same.view.versions.package = boardVersion
    await dom.redraw(same)
    assert.equal(dom.node('versions').textContent, `v${boardVersion}`)
  } finally { await one.board.close() }
  const packageVersion = boardVersion === '0.0.1' ? '0.0.2' : '0.0.1'
  const two = await groupedPage(groupedSource(), { AGENT_BOARD_PACKAGE_VERSION: packageVersion })
  try {
    const dom = await pageDom(two.html, two.model)
    assert.equal(dom.node('versions').textContent, `board script ${boardVersion}, package ${packageVersion}`)
  } finally { await two.board.close() }
})

test('worktree folders show under their repository\'s name and projects with nothing open are not listed', async () => {
  const { worktreeRepoName } = await sourceBoard()
  assert.equal(worktreeRepoName('C:/Feature Folder', 'gitdir: C:/Main Repo/.git/worktrees/feature\r\n', '../..\r\n'), 'Main Repo')
  assert.equal(worktreeRepoName('C:\\Feature Folder', 'gitdir: C:\\Main Repo\\.git\\worktrees\\feature\r\n', '..\\..\r\n'), 'Main Repo')
  assert.equal(worktreeRepoName('/work/features/one', 'gitdir: ../../Main Repo/.git/worktrees/one\n', '../..\n'), 'Main Repo')
  assert.equal(worktreeRepoName('/work/features/one', 'not a gitdir line', '../..\n'), null)
  const root = mkdtempSync(join(tmpdir(), 'board-worktree-parent with space-'))
  const repository = join(root, 'main repository')
  const git = join(repository, '.git')
  const worktree = join(root, 'feature folder')
  const admin = join(git, 'worktrees', 'feature')
  const orphan = join(root, 'orphan worktree')
  mkdirSync(admin, { recursive: true })
  mkdirSync(worktree)
  mkdirSync(orphan)
  writeFileSync(join(worktree, '.git'), `gitdir: ${admin.replaceAll('\\', '/')}\r\n`)
  writeFileSync(join(admin, 'commondir'), '../..\r\n')
  writeFileSync(join(orphan, '.git'), `gitdir: ${join(root, 'removed repository', '.git', 'worktrees', 'orphan').replaceAll('\\', '/')}\n`)
  const source = [
    groupedBlock('47700301', 'codex', 'working', 'feature folder', 'Resolved worktree task', ['- [~] Continue'], 5, worktree),
    groupedBlock('47700302', 'gemini', 'working', 'orphan worktree', 'Orphan worktree task', ['- [~] Continue'], 5, orphan),
    '## closed-project\n### Completed only\n- [x] Done\n',
  ].join('\n')
  let grouped
  try {
    grouped = await groupedPage(source)
    const repos = grouped.model.view.agents.flatMap(agent => [...agent.open, ...agent.cards]).map(ref => ref.repo)
    assert.ok(repos.includes('main repository'), JSON.stringify(repos))
    assert.ok(repos.includes('orphan worktree'), JSON.stringify(repos))
    assert.ok(!grouped.model.view.projects.some(project => project.name === 'closed-project'))
    assert.ok(grouped.model.view.projects.some(project => project.name === 'main repository'))
  } finally {
    await grouped?.board.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('a worktree whose repository was moved shows its own folder name again within half a minute', async () => {
  const { repoLookup } = await import('../scripts/repo-lookup.ts')
  const runtime = await sourceBoard()
  const root = mkdtempSync(join(tmpdir(), 'board-repo-parent with space-'))
  const repository = join(root, 'main repository')
  const moved = join(root, 'moved repository')
  const worktree = join(root, 'feature folder')
  const admin = join(repository, '.git', 'worktrees', 'feature')
  let clock = 0
  const repoOf = repoLookup(runtime.worktreeRepoName, () => clock)
  try {
    mkdirSync(admin, { recursive: true })
    mkdirSync(worktree)
    writeFileSync(join(worktree, '.git'), `gitdir: ${admin.replaceAll('\\', '/')}\r\n`)
    writeFileSync(join(admin, 'commondir'), '../..\r\n')
    assert.equal(repoOf(worktree), 'main repository')
    assert.equal(repoOf(repository), null)
    assert.equal(repoOf('relative-folder'), null)
    assert.ok([repository, moved].every(path => resolve(path).startsWith(resolve(root) + sep)))
    renameSync(repository, moved)
    clock = 29_999
    assert.equal(repoOf(worktree), 'main repository')
    clock = 30_000
    assert.equal(repoOf(worktree), null)

    const projects = runtime.parseProgress(groupedBlock('49930001', 'codex', 'working', 'feature folder', 'Keep the worktree task', ['- [~] Continue'], 5, worktree))
    const view = runtime.buildView(projects, [], null, groupedNow, 0, {}, EN)
    const model = runtime.serveModel(view, [], EN, new Set(), false, undefined, false, { now: groupedNow, repoOf, versions: { board: '1.2.3', package: null }, unreadable: [] })
    assert.deepEqual(model.view.projects.map(project => project.name), ['feature folder'])
    const dom = await pageDom(runtime.servePage(EN, 'synthetic', false, 0, true), model)
    // Working now names the project of each task: the folder's own name now that its repository is not found.
    const rows = pressWalk(dom.node('working-now')).filter(node => node.tag === 'li' && node.getAttribute('data-k') !== null)
    assert.equal(rows.length, 1)
    assert.ok(rows[0].textContent.includes('feature folder'))
    assert.ok(!dom.node('board').textContent.includes('main repository'))

    renameSync(moved, repository)
    clock = 59_999
    assert.equal(repoOf(worktree), null)
    clock = 60_000
    assert.equal(repoOf(worktree), 'main repository')
  } finally {
    assert.ok(resolve(root).startsWith(resolve(tmpdir()) + sep))
    rmSync(root, { recursive: true, force: true })
  }
})

// The text a person sees before pressing anything: closed rows, shelves and panels (inert) and closed details are left out.
// Block labels occupy different lines; concatenating textContent invents a single diagnostic log.
const firstScreenText = node => node.hidden || node.inert === true ? '' : [node.text, ...node.childNodes.filter(child => node.tag !== 'details' || node.open || child.tag === 'summary').map(firstScreenText)].filter(Boolean).join('\n')

test('the first screen of the synthetic big board shows nothing from the never-shown list', async () => {
  const runtime = await sourceBoard()
  const extra = [
    ...Array.from({ length: 20 }, (_, index) => groupedBlock(String(47701000 + index), 'codex', 'working', 'cap-repo', `Synthetic cap open ${index}`, ['- [~] Continue the synthetic work'], 0)),
    ...Array.from({ length: 12 }, (_, index) => groupedBlock(String(47702000 + index), 'codex', 'done', 'cap-repo', `Synthetic cap done ${index}`, ['- [x] Finish the synthetic work'], 180)),
  ].join('\n')
  const source = bigBoard(460) + '\n' + extra
  const projects = runtime.parseProgress(source)
  const ledger = runtime.observeQuestions(runtime.emptyQuestions(), projects, null, [], bigBoardNow).ledger
  const sizes = { progress: Buffer.byteLength(source), store: 0 }
  const warnings = runtime.sizeWarnings(sizes, EN)
  const health = runtime.cutBlockLines(runtime.cutOffBlocks(source), EN)
  const view = {
    ...runtime.buildView(projects, [], null, bigBoardNow, 0, {}, EN, [], {}, ledger),
    ...(warnings.length === 0 ? {} : { warning: warnings.join(' · '), isLarge: true, isCleanable: true }),
    details: runtime.storageDetails(sizes, 0, EN),
    ...(health.length === 0 ? {} : { health }),
  }
  const model = runtime.serveModel(view, [], EN, new Set(), false, undefined, false, { now: bigBoardNow, repoOf: () => null, versions: { board: '1.2.3', package: null }, unreadable: view.unreadable ?? [] })
  const html = runtime.servePage(EN, 'synthetic', false, 0, true)
  const dom = await pageDom(html, model)
  assert.deepEqual(neverShown(['board', 'chips', 'agent-note', 'versions'].map(id => firstScreenText(dom.node(id))).join('\n')), [])
  // Working now draws the tasks with activity in the last half hour, and the Stopped and Done shelves start closed.
  const working = pressWalk(dom.node('working-now')).filter(node => node.tag === 'li' && node.getAttribute('data-k') !== null)
  assert.ok(working.length >= 20)
  assert.equal(working.length, model.view.working.length)
  const shelves = pressWalk(dom.node('board')).filter(node => node.tag === 'section' && node.className?.startsWith('shelf'))
  assert.ok(shelves.length >= 2)
  assert.ok(shelves.every(shelf => !shelf.className.includes('open')))
  // The page never carries the retired agent grouping parameter.
  assert.ok(!html.includes('"group":"agent"'))
})

test('an agent whose block was cut off is named unreadable in the board view, the grouped model and the page', async () => {
  const runtime = await sourceBoard()
  const projects = runtime.parseProgress(groupedSource())
  const plain = runtime.buildView(projects, [], null, groupedNow, 0, {}, EN)
  assert.equal('unreadable' in plain, false)
  const frozen = new Set([runtime.questionScope('shared-repo', 'codex', '47700001')])
  const view = runtime.buildView(projects, [], null, groupedNow, 0, {}, EN, [], {}, undefined, undefined, [], frozen)
  assert.deepEqual(view.unreadable, ['codex'])
  const options = { now: groupedNow, repoOf: () => null, versions: { board: '1.2.3', package: null }, unreadable: view.unreadable }
  const model = runtime.serveModel(view, [], EN, new Set(), false, undefined, false, options)
  assert.deepEqual(model.view.agents.filter(agent => agent.isUnreadable).map(agent => agent.agent), ['codex'])
  const dom = await pageDom(runtime.servePage(EN, 'synthetic', false, 0, true), model)
  assert.ok(dom.node('agent-note').textContent.includes("Codex's progress file could not be read"), dom.node('agent-note').textContent)
})

test('an agent cut off before its first task still shows a warning on its icon and under the icon row', async () => {
  const runtime = await sourceBoard()
  const source = groupedBlock('49920001', 'codex', 'working', 'complete-project', 'Keep the complete task', ['- [~] Continue']) + '\n' +
    groupedBlock('49920002', 'CURSOR', 'working', 'cut-project', '', []).split('\n').slice(0, 2).join('\n')
  const projects = runtime.parseProgress(source)
  const spans = runtime.cutOffSpans(source, true)
  const frozen = runtime.cutOffScopes(projects, spans)
  assert.equal(spans.length, 1)
  assert.deepEqual([...frozen], [runtime.questionScope('cut-project', 'cursor', '49920002')])
  assert.ok(projects.flatMap(project => project.tasks).every(task => task.auto?.agent !== 'cursor'))
  const plain = runtime.buildView(projects, [], null, groupedNow, 0, {}, EN)
  assert.equal('unreadable' in plain, false)
  const view = runtime.buildView(projects, [], null, groupedNow, 0, {}, EN, [], {}, undefined, undefined, [], frozen)
  assert.deepEqual(view.unreadable, ['cursor'])
  const options = { now: groupedNow, repoOf: () => null, versions: { board: '1.2.3', package: null }, unreadable: view.unreadable }
  const model = runtime.serveModel(view, [], EN, new Set(), false, undefined, false, options)
  assert.deepEqual(model.view.agents.filter(agent => agent.isUnreadable).map(agent => agent.agent), ['cursor'])
  const dom = await pageDom(runtime.servePage(EN, 'synthetic', false), model)
  assert.ok(dom.node('agent-note').textContent.includes("Cursor's progress file could not be read"), dom.node('agent-note').textContent)
  // The agent's icon carries the warning badge; the codex icon, which reads fine, does not.
  const chipOf = id => dom.node('chips').childNodes.find(node => node.getAttribute('data-agent') === id)
  const cursor = chipOf('cursor')
  assert.ok(cursor.getAttribute('aria-label').startsWith('Cursor'), cursor.getAttribute('aria-label'))
  assert.ok(cursor.childNodes.some(node => node.className === 'badge bad' && node.textContent === '!'), cursor.textContent)
  assert.ok(!chipOf('codex').childNodes.some(node => node.className?.startsWith('badge')))
  cursor.click()
  assert.equal(cursor.getAttribute('aria-pressed'), 'true')
  assert.ok(dom.node('agent-note').textContent.includes("Cursor's progress file could not be read"))

  const defensive = new Set([...frozen, runtime.questionScope('another-project', 'cursor', '49920003'), runtime.questionScope('claude-project', '', '49920004'), 'invalid', '{}', '["short","cursor"]', '["project","cursor",1]', '["project","cursor","extra","field"]'])
  assert.deepEqual(runtime.buildView(projects, [], null, groupedNow, 0, {}, EN, [], {}, undefined, undefined, [], defensive).unreadable, ['cursor', 'claude'])
  assert.equal('unreadable' in runtime.buildView([], [], null, groupedNow, 0, {}, EN, [], {}, undefined, undefined, [], new Set(['invalid', '{}'])), false)
})

test('an emoji counts as two columns when a board line is cut to the width', async () => {
  const { fit, chatText, buildView, parseProgress } = await sourceBoard()
  for (const emoji of ['✅', '😀', '🧪']) {
    assert.equal(fit(emoji.repeat(5), 10), emoji.repeat(5))
    assert.equal(fit(emoji.repeat(6), 10), `${emoji.repeat(4)}…`)
    assert.ok(terminalWidth(fit(`${emoji}漢${emoji}`, 5)) <= 5)
  }
  assert.equal(fit('漢字漢字', 5), '漢字…')
  const title = '✅'.repeat(150)
  const view = buildView(parseProgress(`## Chat\n### ${title}\n- [ ] Next\n`), [], null, Date.parse('2026-10-25T12:00:00Z'), 0, {}, EN)
  assert.ok(chatText(view, [], [], EN, '/synthetic-home').includes(title), '--chat keeps its existing line budget rather than terminal emoji widths')
})

// The board's model from the sources, as the page gets it from its server (#463).
const sourceModel = async (text, now) => {
  const loader = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL?.startsWith(new URL('../hooks/', import.meta.url).href) && /^\.\.?\//.test(specifier) && !/\.[a-z]+$/i.test(specifier)) return nextResolve(`${specifier}.ts`, context)
      return nextResolve(specifier, context)
    },
  })
  try {
    const [{ serveModel }, { buildView }, { parseProgress }, { STRINGS }] = await Promise.all([import('../hooks/serve.ts'), import('../hooks/view.ts'), import('../hooks/parse.ts'), import('../hooks/strings.ts')])
    return JSON.parse(JSON.stringify(serveModel(buildView(parseProgress(text), [], null, now, 0, {}, STRINGS.en), [], STRINGS.en)))
  } finally { loader.deregister() }
}

const ONE_LINE_NOW = Date.parse('2026-10-28T12:00:00Z')
const LONG_STEP = 'Write the report and then check every table twice. '.repeat(6).trim()
const LONG_TITLE = `Wrote the whole work log into the heading: ${'checked one more thing, '.repeat(24)}done`
const ONE_LINE_FILE = `## Home
### Weekly plan
- [x] A short step
- [ ] ${LONG_STEP}
- [ ] Send it

## demo
<!-- auto session=aaaa1111 agent=codex state=done updated=2026-10-28T11:00:00Z -->
### ${LONG_TITLE}
- [x] Finished
<!-- /auto session=aaaa1111 -->
`
const clipsOf = dom => pressWalk(dom.node('board')).filter(node => node.tag === 'details' && node.className?.includes('clip'))

test('the agent first page keeps step notes and card notes on one line with their full text on open', async () => {
  const note = 'A detailed synthetic review note '.repeat(20).trim()
  const context = 'Background for the synthetic review '.repeat(20).trim()
  const step = 'Review the complete synthetic plan '
  const source = [
    groupedBlock('47700901', 'codex', 'working', 'clip-repo', 'Review the plan', [`> Context: ${context}`, `- [~] ${step} — ${note}`]),
    groupedBlock('47700902', 'cursor', 'waiting', 'clip-repo', 'Choose the plan', [`- [?] Approve the plan, OK? — ${note}`]),
  ].join('\n')
  const { board, model, html } = await groupedPage(source)
  try {
    const dom = await pageDom(html, model)
    const clips = clipsOf(dom)
    const row = model.groups.flatMap(group => group.rows).find(row => row.title === 'Review the plan')
    const fullStep = `${row.steps[0].text} — ${row.steps[0].note}`
    for (const whole of [note, context, fullStep]) {
      const clip = clips.find(node => node.childNodes[0].childNodes.some(child => child.className === 'whole' && child.textContent === whole))
      assert.ok(clip, whole)
      assert.equal(clip.open, false)
      const short = clip.childNodes[0].childNodes.find(child => child.className === 'short').textContent
      assert.ok(Array.from(short).length <= 400 && !/[\r\n]/.test(short))
      clip.open = true
      clip.events.toggle()
    }
    assert.ok(html.includes('white-space:nowrap;overflow:hidden;text-overflow:ellipsis'))
    await dom.redraw(model)
    assert.ok(clipsOf(dom).filter(clip => clips.some(old => old.childNodes[0].textContent === clip.childNodes[0].textContent)).every(clip => clip.open))
  } finally { await board.close() }
})

test('closing a clipped step or step fold right before a redraw stays closed and ignores its stale toggle (#1456)', async () => {
  const step = 'Review the complete synthetic rollout plan'
  const note = 'Detailed note repeated '.repeat(8).trim()
  const source = groupedBlock('47700911', 'codex', 'working', 'clip-repo', 'Close race plan', [
    `- [~] ${step} — ${note}`,
    '- [ ] Second synthetic open step',
    '- [ ] Third synthetic open step',
  ])
  const { board, model, html } = await groupedPage(source)
  try {
    const dom = await pageDom(html, model)
    const findClip = () => clipsOf(dom).find(node => pressWalk(node).some(child => child.className === 'whole' && child.textContent?.includes(step)))
    const findFold = () => pressWalk(dom.node('board')).find(node => node.tag === 'details' && !node.className?.includes('clip') && pressWalk(node).some(child => child.textContent?.includes('Second synthetic open step')))
    const clip = findClip()
    const fold = findFold()
    assert.ok(clip && fold)
    clip.open = true
    clip.events.toggle()
    fold.open = true
    fold.events.toggle()
    await dom.redraw(model)
    const clipBefore = findClip()
    const foldBefore = findFold()
    assert.equal(clipBefore.open, true)
    assert.equal(foldBefore.open, true)

    // User closes both synchronously, and a redraw runs before either queued toggle event fires.
    clipBefore.open = false
    foldBefore.open = false
    await dom.redraw(model)
    const clipAfter = findClip()
    const foldAfter = findFold()
    assert.equal(clipAfter.open, false)
    assert.equal(foldAfter.open, false)

    // Even if the user re-opens them on the new DOM before the detached elements' stale toggles fire,
    // the stale toggle events cannot overwrite the new open state.
    clipAfter.open = true
    clipAfter.events.toggle()
    foldAfter.open = true
    foldAfter.events.toggle()
    clipBefore.events.toggle()
    foldBefore.events.toggle()
    await dom.redraw(model)
    assert.equal(findClip().open, true)
    assert.equal(findFold().open, true)
  } finally { await board.close() }
})

test('a step longer than one line shows one line on the card and its full text on open', async () => {
  const dom = await pageDom(await sourcePage('en'), await sourceModel(ONE_LINE_FILE, ONE_LINE_NOW))
  const steps = pressWalk(dom.node('board')).filter(node => node.tag === 'li' && node.parentNode?.className === 'steps')
  assert.equal(steps.length, 3)
  // Every step has a keyboard-reachable expand, including text that happens to fit.
  assert.ok(steps.every(step => pressWalk(step).some(node => node.tag === 'details')))
  const clip = pressWalk(steps[1]).find(node => node.tag === 'details')
  assert.equal(clip.open, false)
  // Its toggle is a summary, which a keyboard reaches and opens with Enter or Space.
  const summary = clip.childNodes[0]
  assert.equal(summary.tag, 'summary')
  // The line is the start of the step on one line; the style draws the ellipsis at the width of the card.
  const shown = summary.childNodes.find(node => node.className === 'short').textContent
  assert.ok(shown.length > 100 && Array.from(shown).length <= 220 && LONG_STEP.startsWith(shown), shown)
  assert.ok(!/\s{2}|[\r\n]/.test(shown), shown)
  const html = await sourcePage('en')
  assert.ok(html.includes('white-space:nowrap;overflow:hidden;text-overflow:ellipsis'))
  // Open, the whole step is there, word for word; nothing is cut from the record.
  assert.equal(summary.childNodes.find(node => node.className === 'whole').textContent, LONG_STEP)
  // The Done row of a heading that is a whole log keeps to one line as well.
  const title = pressWalk(dom.node('board')).find(node => node.className === 'r-title' && node.textContent.startsWith('Wrote the whole work log'))
  assert.ok(title)
  assert.ok(Array.from(title.textContent).length <= 220 && !/[\r\n]/.test(title.textContent), title.textContent)
  assert.ok(LONG_TITLE.startsWith(title.textContent))
})

test('a Done button names a long step by its first words', async () => {
  const text = `## Home\n### Weekly plan\n- [ ] ${LONG_STEP}\n- [ ] Send it\n\n### Ask\n- [?] ${LONG_STEP}?\n`
  const dom = await pageDom(await sourcePage('en'), await sourceModel(text, ONE_LINE_NOW))
  // The task rows' own Done buttons (the primary ones) name the next step.
  const done = dom.buttons().filter(button => button.className === 'primary' && button.textContent.startsWith('Done: '))
  assert.ok(done.length >= 1, dom.buttons().map(button => button.textContent).join(' | '))
  for (const button of done) {
    const words = button.textContent.slice('Done: '.length)
    assert.ok(Array.from(words).length <= 36 && words.endsWith('…'), words)
    assert.ok(LONG_STEP.startsWith(words.slice(0, -1)))
  }
  // Each step's own Done button is the page's button, as Confirm done and Copy are, not the browser's grey one.
  const stepDone = dom.buttons().filter(button => button.className !== 'primary' && button.textContent.startsWith('Done: '))
  assert.ok(stepDone.length >= 1, dom.buttons().map(button => `${button.className}: ${button.textContent}`).join(' | '))
  for (const button of stepDone) assert.equal(button.className, 'btn', button.textContent)
  // A press still names the whole step, so it ticks that step and no other.
  for (const button of done) button.click()
  await dom.flush()
  assert.equal(dom.requests.length, done.length)
  for (const request of dom.requests) {
    assert.equal(request.path, '/api/act')
    assert.equal(request.body.type, 'tick')
    assert.ok(request.body.text.startsWith(LONG_STEP.slice(0, 30)))
  }
  assert.ok(dom.requests.some(request => request.body.text === LONG_STEP))
})

test('a clipped step keeps its open state across a refresh', async () => {
  const model = await sourceModel(ONE_LINE_FILE, ONE_LINE_NOW)
  const dom = await pageDom(await sourcePage('en'), model)
  // The page draws the board again only when it changed, so each draw here changes a count.
  const drawn = count => ({ ...model, counts: { ...model.counts, active: count } })
  // The clips of the Weekly plan's steps, in order: its finished step first, then the next one.
  const stepClips = () => clipsOf(dom).filter(node => node.parentNode?.tag === 'li' && node.parentNode.parentNode?.className === 'steps')
  const stepClip = () => stepClips()[0]
  const otherClip = () => stepClips()[1]
  const first = stepClip()
  assert.equal(first.open, false)
  first.open = true
  first.events.toggle()
  // The board is drawn again: the step is a new element, and it is still open.
  await dom.redraw(drawn(7))
  const second = stepClip()
  assert.notEqual(second, first)
  assert.equal(second.open, true)
  await dom.redraw(drawn(8))
  assert.equal(stepClip().open, true)
  // Closing it is kept too.
  stepClip().open = false
  stepClip().events.toggle()
  await dom.redraw(drawn(9))
  assert.equal(stepClip().open, false)
  // Each step is a separate one: opening the next step leaves the first closed.
  otherClip().open = true
  otherClip().events.toggle()
  await dom.redraw(drawn(10))
  assert.equal(stepClip().open, false)
  assert.equal(otherClip().open, true)
})

test("a card's notes show as one line with the full text on open", async () => {
  const notes = ['First synthetic note '.repeat(20), 'Second synthetic note '.repeat(20), 'Third synthetic note '.repeat(20)].map(note => note.trim())
  const context = 'Question context '.repeat(40).trim()
  const stoppedContext = 'Stopped context '.repeat(40).trim()
  const file = `## Home\n### Weekly plan\n${notes.map(note => `> ${note}`).join('\n')}\n- [ ] Review\n\n## demo\n<!-- auto session=aaaa1111 agent=codex state=waiting updated=2026-10-28T11:00:00Z -->\n### Choose\n> Context: ${context}\n- [?] Ship the plan, OK?\n<!-- /auto session=aaaa1111 -->\n<!-- auto session=bbbb2222 agent=codex state=ended updated=2026-10-27T11:00:00Z -->\n### Stopped\n> Context: ${stoppedContext}\n- [?] Keep the draft, OK?\n<!-- /auto session=bbbb2222 -->\n<!-- auto session=cccc3333 agent=codex state=ended updated=2026-10-27T10:00:00Z -->\n### Quiet\n- [?] Pick a name, OK?\n<!-- /auto session=cccc3333 -->\n`
  const model = await sourceModel(file, ONE_LINE_NOW)
  const row = model.groups.flatMap(group => group.rows).find(row => row.title === 'Weekly plan')
  for (const note of notes) assert.ok(row.context.includes(note))
  const dom = await pageDom(await sourcePage('en'), model)
  const contexts = () => clipsOf(dom).filter(node => node.className.includes('context'))
  for (const whole of [row.context, context, stoppedContext]) {
    const matches = contexts().filter(node => node.childNodes[0].childNodes.find(node => node.className === 'whole').textContent === whole)
    assert.ok(matches.length > 0)
    for (const clip of matches) {
      assert.equal(clip.open, false)
      const summary = clip.childNodes[0]
      assert.equal(summary.tag, 'summary')
      // The line is the start of the text on one line; the style draws the ellipsis at the width of the card.
      const line = summary.childNodes.find(node => node.className === 'short').textContent
      assert.ok(Array.from(line).length <= 220 && !/[\r\n]/.test(line))
      assert.ok(line.length > 100 && whole.startsWith(line) && line !== whole)
      clip.open = true
      clip.events.toggle()
    }
  }
  await dom.redraw({ ...model, counts: { ...model.counts, active: 7 } })
  assert.ok(contexts().every(clip => clip.open))
  // A card with no note has no empty expand for a keyboard to land on.
  assert.ok(clipsOf(dom).every(clip => clip.childNodes[0].childNodes.find(node => node.className === 'whole').textContent !== ''))
})

test("a waiting card's note shows as one line with the full text on open", async () => {
  const question = `${'Can the reviewer check the complete plan '.repeat(14).trim()}?`
  const note = 'A detailed synthetic note for the reviewer '.repeat(20).trim()
  const context = 'Context that the note takes the place of'
  const fallback = 'Context for a question without a note'
  const file = `## demo\n<!-- auto session=aaaa1111 agent=codex state=waiting updated=2026-10-28T11:00:00Z -->\n### Choose\n> Context: ${context}\n- [?] ${question} — ${note}\n<!-- /auto session=aaaa1111 -->\n<!-- auto session=bbbb2222 agent=codex state=waiting updated=2026-10-28T11:00:00Z -->\n### Fallback\n> Context: ${fallback}\n- [?] Keep the draft, OK?\n<!-- /auto session=bbbb2222 -->\n`
  const model = await sourceModel(file, ONE_LINE_NOW)
  const ask = model.asks.find(item => item.task === 'Choose')
  assert.equal(ask.text, question)
  assert.equal(ask.note, note)
  assert.equal(ask.context, context)
  assert.ok(ask.noteLine.endsWith('…') && Array.from(ask.noteLine).length <= 400)
  assert.ok(!/[\r\n]/.test(ask.noteLine))
  const html = await sourcePage('en')
  const dom = await pageDom(html, model)
  const cards = () => pressWalk(dom.node('board')).filter(node => node.tag === 'article' && node.className === 'card')
  const choose = () => cardWithKey(dom, ask.key).parentNode
  const noteClip = () => pressWalk(choose()).find(node => node.tag === 'details' && node.className === 'clip note')
  const clip = noteClip()
  assert.equal(clip.open, false)
  const summary = clip.childNodes[0]
  assert.equal(summary.tag, 'summary')
  // The card shows the start of the note on one line (the page keeps 220 characters of it); the style draws the ellipsis.
  const shortNote = summary.childNodes.find(node => node.className === 'short').textContent
  assert.ok(shortNote.length > 100 && Array.from(shortNote).length <= 220 && ask.noteLine.startsWith(shortNote), shortNote)
  assert.equal(summary.childNodes.find(node => node.className === 'whole').textContent, note)
  assert.ok(html.includes('white-space:nowrap;overflow:hidden;text-overflow:ellipsis'))
  assert.ok(!pressWalk(choose()).some(node => node.className?.includes('context')))
  assert.ok(cards().some(card => pressWalk(card).some(node => node.className === 'whole' && node.textContent === fallback)))
  clip.open = true
  clip.events.toggle()
  await dom.redraw({ ...model, counts: { ...model.counts, active: 7 } })
  assert.equal(noteClip().open, true)
  noteClip().open = false
  noteClip().events.toggle()
  await dom.redraw({ ...model, counts: { ...model.counts, active: 8 } })
  assert.equal(noteClip().open, false)
})

// Old archive and journal months move to an archives folder (#922).
test('--tidy moves archive and journal months older than 3 months to the archives folder, skips a taken name and deletes nothing', () => {
  tidyFixture(f => {
    writeFileSync(f.path, '## Synthetic\n')
    const name = { old: 'progress-archive-2026-05.md', oldJournal: 'progress-journal-2026-06.md', taken: 'progress-archive-2026-07.md' }
    const kept = ['progress-archive-2026-08.md', 'progress-journal-2026-09.md', 'progress-archive-2026-10.md']
    for (const one of [...Object.values(name), ...kept]) writeFileSync(join(f.dir, one), `synthetic ${one}\n`)
    mkdirSync(join(f.dir, 'archives'))
    writeFileSync(join(f.dir, 'archives', name.taken), 'older words that must survive\n')
    const result = f.command(['--tidy'])
    assert.equal(result.status, 0, result.stderr)
    for (const one of [name.old, name.oldJournal]) {
      assert.ok(!existsSync(join(f.dir, one)), `${one} stays behind`)
      assert.equal(readFileSync(join(f.dir, 'archives', one), 'utf8'), `synthetic ${one}\n`)
    }
    assert.equal(readFileSync(join(f.dir, name.taken), 'utf8'), `synthetic ${name.taken}\n`)
    assert.equal(readFileSync(join(f.dir, 'archives', name.taken), 'utf8'), 'older words that must survive\n')
    for (const one of kept) assert.equal(readFileSync(join(f.dir, one), 'utf8'), `synthetic ${one}\n`)
    assert.equal(readdirSync(join(f.dir, 'archives')).length, 3)
  })
})

test('the pane makes the archives folder and moves an old month with this system’s own commands, never over a taken name, in a folder named with brackets and a quote', { timeout: 60_000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-board [months] o'k-"))
  try {
    const isWin = process.platform === 'win32'
    const run = argv => spawnSync(argv[0], argv.slice(1), { encoding: 'utf8', timeout: 30_000 })
    const folder = join(dir, 'archives')
    // A second run finds the folder there and still succeeds.
    for (let n = 0; n < 2; n++) assert.equal(run(makeFolderCommand(isWin, folder)).status, 0)
    assert.ok(statSync(folder).isDirectory())
    const from = join(dir, 'progress-archive-2026-05.md')
    writeFileSync(from, '## synthetic May\n')
    assert.equal(run(moveFileCommand(isWin, from, join(folder, 'progress-archive-2026-05.md'))).status, 0)
    assert.equal(existsSync(from), false)
    assert.equal(readFileSync(join(folder, 'progress-archive-2026-05.md'), 'utf8'), '## synthetic May\n')
    writeFileSync(from, '## synthetic May again\n')
    run(moveFileCommand(isWin, from, join(folder, 'progress-archive-2026-05.md')))
    assert.equal(readFileSync(from, 'utf8'), '## synthetic May again\n')
    assert.equal(readFileSync(join(folder, 'progress-archive-2026-05.md'), 'utf8'), '## synthetic May\n')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

const pageLoadReads = async (sessions, projects, taskBytes) => {
  const board = serveIn()
  const urls = []
  try {
    const stamp = new Date().toISOString()
    const step = '- [x] Synthetic finished step of some length to fill the line\n'
    const text = Array.from({ length: projects }, (_, p) => {
      const blocks = Array.from({ length: sessions }, (__, n) => n).filter(n => n % projects === p).map(n => {
        const id = `s${String(n).padStart(7, '0')}`
        return `<!-- auto session=${id} agent=codex state=working updated=${stamp} -->\n### Synthetic plan ${n}\n- [~] Work\n<!-- /auto session=${id} -->\n`
      }).join('')
      return `## project-${p}\n${blocks}### Hand-kept ${p}\n${step.repeat(Math.ceil(taskBytes / projects / step.length))}`
    }).join('\n')
    writeFileSync(board.path, text)
    const probe = join(board.dir, 'load-reads.json')
    const preload = join(board.dir, 'load-reads.cjs')
    writeFileSync(preload, `if (process.argv.includes('--serve-child')) {
  const fs = require('node:fs')
  const read = fs.readFileSync
  let reads = 0
  let seen = false
  fs.readFileSync = (file, ...args) => { if (!seen) reads += 1; return read(file, ...args) }
  const http = require('node:http')
  const emit = http.Server.prototype.emit
  http.Server.prototype.emit = function (event, ...args) {
    if (event === 'request' && String(args[0].url).startsWith('/api/board') && !seen) {
      const end = args[1].end
      args[1].end = function (...values) { seen = true; fs.writeFileSync(${JSON.stringify(probe)}, String(reads)); return end.apply(this, values) }
    }
    return emit.call(this, event, ...args)
  }
  require('node:module').syncBuiltinESMExports()
}`)
    board.env.NODE_OPTIONS = `--require ${JSON.stringify(preload)}`
    const output = await board.serve()
    const url = board.urlOf(output)
    assert.ok(url)
    urls.push(url)
    const response = await fetch(new URL('/api/board', url), { headers: { 'x-board-token': new URL(url).searchParams.get('t') } })
    assert.equal(response.status, 200)
    await response.arrayBuffer()
    return { reads: Number(readFileSync(probe, 'utf8')), bytes: text.length }
  } finally { await board.end(urls) }
}

test('a board with 100 sessions in 70 projects keeps the page load read count of the normal board', { timeout: 60_000 }, async () => {
  const normal = await pageLoadReads(10, 7, 60_000)
  const scale = await pageLoadReads(100, 70, 600_000)
  assert.ok(scale.bytes > 600_000)
  console.log(`PAGE LOAD READS normal=${normal.reads} scale=${scale.reads}`)
  assert.equal(scale.reads, normal.reads)
})

test('a Hidden notice restores that exact question directly, including after a refresh', async () => {
  for (const lang of ['en', 'zh-TW', 'zh-CN']) {
    const html = await sourcePage(lang)
    const words = JSON.parse(html.match(/<script[^>]*id="words"[^>]*>([\s\S]*?)<\/script>/)[1])
    const model = cardsModel()
    model.asks[0].unhideKey = 'hidden:synthetic-restore-key'
    const dom = await pageDom(html, model, { post: async ({ body }) => ({ ok: true, json: async () => ({ ok: true, note: body.type === 'hide' ? words.boardHidden?.replace('\u0001', 'Publish, OK?') || 'Synthetic hidden notice' : 'Synthetic shown notice' }) }) })
    dom.buttons().find(button => button.textContent === words.answeredHide).click()
    await dom.flush()
    await dom.flush()
    const hidden = { ...model, asks: [], hidden: [{ key: 'hidden:synthetic-restore-key', project: 'Demo', agent: 'codex', task: 'Plan', text: 'Publish, OK?' }] }
    await dom.redraw(hidden)
    const notice = pressWalk(dom.node('board')).find(node => node.className?.startsWith('press-result') && node.textContent.includes('hidden notice'))
    assert.ok(notice, 'the hide result remains available')
    const undo = pressWalk(notice).find(node => node.tag === 'button' && node.textContent === words.showAgain)
    assert.ok(undo, 'Show again is on the Hidden notice itself')
    undo.click()
    await dom.flush()
    await dom.flush()
    assert.deepEqual(dom.requests.map(one => [one.body.key, one.body.type]), [['ask', 'hide'], ['hidden:synthetic-restore-key', 'unhide']])
  }
})

test('after Send the hide button named by each README and guide is visible without More', async () => {
  const isVisible = node => {
    for (let one = node; one; one = one.parentNode) if (one.hidden || one.inert || String(one.className || '').split(' ').includes('gone')) return false
    return true
  }
  for (const [lang, readme, guide] of [['en', 'README.md', 'docs/GUIDE.md'], ['zh-TW', 'README.zh-TW.md', 'docs/GUIDE.zh-TW.md'], ['zh-CN', 'README.zh-CN.md', 'docs/GUIDE.zh-CN.md']]) {
    const html = await sourcePage(lang)
    const words = JSON.parse(html.match(/<script[^>]*id="words"[^>]*>([\s\S]*?)<\/script>/)[1])
    const model = cardsModel()
    model.asks[0].send = 'send'
    const dom = await pageDom(html, model, { confirm: () => true, post: async () => ({ ok: true, json: async () => ({ ok: true, note: 'Synthetic sent notice' }) }) })
    const card = pressWalk(dom.node('board')).find(node => node.getAttribute('data-ref-key') === 'ask')
    const send = selectAnswer(card, 'Yes')
    assert.equal(send.getAttribute('aria-label'), words.pgSendChoice)
    assert.ok(send)
    send.click()
    await dom.flush()
    await dom.flush()
    const hide = pressWalk(card).find(node => node.tag === 'button' && node.textContent === words.answeredHide && isVisible(node))
    assert.ok(hide, 'the documented hide button is visible after sending')
    for (const file of [readme, guide]) assert.ok(readFileSync(new URL('../' + file, import.meta.url), 'utf8').includes('**' + words.answeredHide + '**'), file)
    hide.click()
    await dom.flush()
    assert.equal(dom.requests.at(-1).body.type, 'hide')
  }
})

test('#1085: the page draws a cell per step up to 12, one fill with a mark at the current step above, and the count alone for one step', async () => {
  const html = await sourcePage()
  const model = redesignModel()
  const rowOf = (title, cells, done, total) => ({ ...model.groups[0].rows[0], key: title, title, due: '', cells, done, total, steps: [{ text: 'Synthetic step', status: 'doing', isCurrent: true, line: [{ text: 'Synthetic step' }] }] })
  model.groups[0].rows = [
    rowOf('Seven steps', 'xxxx~ -', 4, 6),
    rowOf('Thirty steps', `x ~${' '.repeat(27)}`, 1, 30),
    rowOf('One step', '~', 0, 1),
  ]
  const dom = await pageDom(html, model)
  const all = pressWalk(dom.node('board'))
  const progress = title => {
    const row = all.find(node => node.tag === 'li' && pressWalk(node).some(one => one.className === 'r-title' && one.textContent === title))
    assert.ok(row, title)
    return pressWalk(row).find(node => node.className === 'prog')
  }
  const seven = progress('Seven steps')
  assert.equal(seven.getAttribute('aria-label'), '4/6 · Synthetic step')
  const bar = pressWalk(seven).find(node => node.className === 'pbar')
  assert.equal(bar.getAttribute('aria-hidden'), 'true')
  assert.deepEqual(bar.childNodes.map(node => node.className), ['c-x', 'c-x', 'c-x', 'c-x', 'c-c', 'c-t', 'c-n'])
  assert.equal(pressWalk(seven).find(node => node.className === 'pcount').textContent, '4/6')
  const thirty = pressWalk(progress('Thirty steps')).find(node => node.className === 'pbar cont')
  const [fill, mark] = thirty.childNodes
  assert.equal(fill.style.width, '3.3%')
  // The mark sits at the [~] step (the third), not at the open step before it.
  assert.equal(mark.className, 'c-c')
  assert.equal(mark.style.left, 'calc(6.7% - 1px)')
  const one = progress('One step')
  assert.equal(pressWalk(one).some(node => String(node.className).startsWith('pbar')), false)
  assert.equal(pressWalk(one).find(node => node.className === 'pcount').textContent, '0/1')
})

test('#1085: a style picked on the page is written to the settings file with its other keys, served at once, and a bad pick or an unreadable file changes nothing', { timeout: 30_000 }, async () => {
  const board = await page()
  try {
    const settings = join(board.dir, 'progress-settings.json')
    writeFileSync(settings, '{"historyDays":3}')
    assert.equal((await board.call('GET', '/api/board')).json().barStyle, 'ink')
    const picked = await board.call('POST', '/api/style', { body: { style: 'green' } })
    assert.equal(picked.status, 200)
    assert.deepEqual(JSON.parse(readFileSync(settings, 'utf8')), { historyDays: 3, style: 'green' })
    // Served at once: the server keeps its own pick without waiting for its 10-second read.
    assert.equal((await board.call('GET', '/api/board')).json().barStyle, 'green')
    for (const body of [{ style: 'pink' }, { style: 3 }, {}]) assert.equal((await board.call('POST', '/api/style', { body })).status, 400)
    assert.deepEqual(JSON.parse(readFileSync(settings, 'utf8')), { historyDays: 3, style: 'green' })
    writeFileSync(settings, '{"historyDays":3,')
    assert.equal((await board.call('POST', '/api/style', { body: { style: 'blue' } })).status, 409)
    assert.equal(readFileSync(settings, 'utf8'), '{"historyDays":3,')
  } finally { await board.close() }
})

test('Settings has one labelled button and six accessible sections in every language and keeps focus inside until closed', async () => {
  for (const [lang, words] of [['en', EN], ['zh-TW', ZH_TW], ['zh-CN', ZH_CN]]) {
    const html = await sourcePage(lang)
    assert.equal((html.match(/data-settings-toggle\b/g) ?? []).length, 2, 'one markup button and one head-script selector')
    assert.doesNotMatch(html, /data-theme-toggle|data-look-menu/)
    assert.match(html, /role="dialog" aria-modal="true" aria-labelledby="settings-title"/)
    const panel = html.match(/<div id="settings"[\s\S]*?(?=<script type="application\/json")/)[0]
    for (const label of [words.settingsTitle, words.settingsLanguage, words.themeMenu, words.settingsNotifications, words.settingsApprovals, words.settingsStorage, words.settingsClose, 'English', '繁體中文', '简体中文']) assert.ok(panel.includes(label), label)
    assert.equal((panel.match(/<section\b/g) ?? []).length, 6)
    const dom = await pageDom(html, redesignModel(), { width: 375 })
    assert.equal(dom.node('settings').hidden, true)
    dom.node('settings-toggle').click()
    assert.equal(dom.node('settings').hidden, false)
    assert.equal(dom.node('shell').inert, true)
    assert.equal(dom.active(), dom.node('settings-close'))
    let prevented = false
    dom.node('settings-lang').focus()
    dom.key({ key: 'Tab', shiftKey: true, preventDefault: () => { prevented = true } })
    assert.equal(prevented, false, 'normal Tab moves through the panel')
    dom.node('settings-close').focus()
    dom.key({ key: 'Tab', shiftKey: true, preventDefault: () => { prevented = true } })
    assert.equal(prevented, true)
    assert.notEqual(dom.active(), dom.node('settings-toggle'), 'Shift+Tab remains in the panel')
    dom.key({ key: 'Escape', preventDefault() {} })
    assert.equal(dom.node('settings').hidden, true)
    assert.equal(dom.node('shell').inert, false)
    assert.equal(dom.active(), dom.node('settings-toggle'))
    dom.node('settings-toggle').click()
    dom.node('settings-close').click()
    assert.equal(dom.active(), dom.node('settings-toggle'))
  }
})

test('Settings language in the file beats baked and system language, --lang beats the file, and Automatic follows the system', () => {
  const code = `process.env.LANG = 'zh-CN'\n${BOARD_SCRIPT}`
  const saved = { 'progress-settings.json': '{"lang":"en"}' }
  assert.ok(run('zh-TW', [], saved, FILE, code).startsWith('Progress'))
  assert.ok(run('en', [], { 'progress-settings.json': '{"lang":"zh-TW"}' }, FILE, code).startsWith('進度'))
  assert.ok(run('en', [], { 'progress-settings.json': '{"lang":"zh-CN"}' }, FILE, code).startsWith('进度'))
  assert.ok(run('en', ['--lang', 'zh-TW'], saved, FILE, code).startsWith('進度'))
  assert.ok(run('zh-TW', [], { 'progress-settings.json': '{"lang":"auto"}' }, FILE, code).startsWith('进度'))
  assert.ok(run('zh-TW', ['--lang', 'auto'], saved, FILE, code).startsWith('进度'))
  assert.ok(run('zh-TW', [], { 'progress-settings.json': '{"lang":"unknown"}' }, FILE, code).startsWith('進度'))
  assert.ok(run('zh-TW', [], {}, FILE, code).startsWith('進度'))
  assert.ok(run('', [], {}, FILE, code).startsWith('进度'))
})

test('Settings language saves alongside other keys, reloads the running page, localizes later actions and refuses damaged settings', { timeout: 30_000 }, async () => {
  const board = await page('', { LANG: 'zh-TW' })
  try {
    const settings = join(board.dir, 'progress-settings.json')
    writeFileSync(settings, '{"historyDays":3,"style":"green"}')
    for (const [lang, words] of [['zh-CN', ZH_CN], ['zh-TW', ZH_TW], ['en', EN], ['auto', ZH_TW]]) {
      const picked = await board.call('POST', '/api/language', { body: { lang } })
      assert.equal(picked.status, 200)
      assert.deepEqual(JSON.parse(readFileSync(settings, 'utf8')), { historyDays: 3, style: 'green', lang })
      const html = (await board.call('GET', `/?t=${board.token}`)).body
      assert.ok(html.includes(`<h2 id="settings-title">${words.settingsTitle}</h2>`))
      assert.ok(html.includes(`<option value="${lang}" selected>`))
      assert.equal((await board.call('GET', '/api/board')).json().lang, lang)
      assert.equal((await board.call('POST', '/api/style', { body: { style: 'wrong' } })).json().note, words.pressFailed)
    }
    for (const lang of ['wrong', 3, null, {}, 'zh']) assert.equal((await board.call('POST', '/api/language', { body: { lang } })).status, 400)
    for (const damaged of ['{"historyDays":3,', 'null', '[]']) {
      writeFileSync(settings, damaged)
      const failed = await board.call('POST', '/api/language', { body: { lang: 'en' } })
      assert.equal(failed.status, 409)
      assert.equal(failed.json().note, ZH_TW.barStyleUnreadable)
      assert.equal(readFileSync(settings, 'utf8'), damaged)
    }
  } finally { await board.close() }
})

test('Settings shows the setup language the board uses when no language is saved, not Automatic', { timeout: 30_000 }, async () => {
  // The helper's board script holds English from setup; the system says Traditional Chinese.
  const board = await page('', { LANG: 'zh-TW' })
  try {
    const html = (await board.call('GET', `/?t=${board.token}`)).body
    assert.ok(html.includes('<option value="en" selected>'), 'the setup language is the one shown')
    assert.ok(!html.includes('<option value="auto" selected>'))
  } finally { await board.close() }
})

test('Settings language reloads after a successful change, restores its notice, and reports a failed write without reloading', async () => {
  const html = await sourcePage()
  const sessionStore = new Map()
  let reloads = 0
  let isOk = true
  const dom = await pageDom(html, redesignModel(), {
    sessionStore, onReload: () => { reloads += 1 },
    post: async request => {
      assert.equal(request.path, '/api/language')
      return { ok: isOk, json: async () => ({ note: isOk ? EN.settingsLanguageChanged : EN.barStyleUnreadable }) }
    },
  })
  dom.node('settings-lang').value = 'zh-TW'
  dom.node('settings-lang').events.change()
  await dom.settle()
  assert.equal(reloads, 1)
  assert.deepEqual(dom.requests[0].body, { lang: 'zh-TW' })
  const reloaded = await pageDom(await sourcePage('zh-TW'), redesignModel(), { sessionStore })
  assert.equal(reloaded.node('settings').hidden, false)
  assert.equal(reloaded.node('settings-result').textContent, ZH_TW.settingsLanguageChanged)
  isOk = false
  dom.node('settings-lang').value = 'zh-CN'
  dom.node('settings-lang').events.change()
  await dom.settle()
  assert.equal(reloads, 1)
  assert.equal(dom.node('settings-result').textContent, EN.barStyleUnreadable)
  assert.equal(dom.node('settings-lang').value, 'zh-TW', 'a failed write restores the last saved choice')
  assert.equal(dom.node('settings-lang').disabled, false)
})

test('Settings notifications start off, ask permission once, notify each new waiting card once across reloads and focus the page on a click', async () => {
  const notices = []
  let prompts = 0
  let focuses = 0
  class Notification {
    static permission = 'default'
    static async requestPermission() { prompts += 1; this.permission = 'granted'; return 'granted' }
    constructor(title, options) { this.title = title; this.options = options; notices.push(this) }
    close() { this.closed = true }
  }
  const storage = new Map()
  const model = redesignModel()
  model.asks = [{ ...model.asks[0], questionId: 'settings-question-one', agent: 'codex', text: 'Review this change?', isSending: false }]
  const html = await sourcePage()
  const dom = await pageDom(html, model, { storage, notification: Notification, onFocus: () => { focuses += 1 } })
  assert.equal(notices.length, 0)
  assert.equal(dom.node('settings-notify').getAttribute('aria-checked'), 'false')
  dom.node('settings-notify').click()
  await dom.flush()
  assert.equal(prompts, 1)
  assert.equal(notices.length, 1)
  assert.equal(notices[0].title, 'Review this change?')
  assert.equal(notices[0].options.body, 'Codex')
  notices[0].onclick()
  assert.equal(focuses, 1)
  assert.equal(notices[0].closed, true)
  await dom.redraw(model)
  assert.equal(notices.length, 1)
  const reloaded = await pageDom(html, model, { storage, notification: Notification })
  assert.equal(notices.length, 1)
  assert.equal(prompts, 1)
  const approval = { ...model, asks: [...model.asks, { ...model.asks[0], key: 'new-approval', questionId: 'settings-approval-two', text: 'Approve this change?' }] }
  await reloaded.redraw(approval)
  assert.equal(notices.length, 2)
  await reloaded.redraw(approval)
  assert.equal(notices.length, 2)
  reloaded.node('settings-notify').click()
  assert.equal(storage.get('agent-board.notifications'), 'off')
})

test('Settings notifications stay off after denial or dismissal without another prompt and unavailable phone notifications are hidden', async () => {
  for (const answer of ['denied', 'default']) {
    let prompts = 0
    class Notification {
      static permission = 'default'
      static async requestPermission() { prompts += 1; this.permission = answer; return answer }
    }
    const storage = new Map()
    const html = await sourcePage()
    const dom = await pageDom(html, redesignModel(), { storage, notification: Notification })
    dom.node('settings-notify').click()
    await dom.flush()
    assert.equal(dom.node('settings-notify').getAttribute('aria-checked'), 'false')
    if (answer === 'denied') assert.equal(dom.node('settings-result').textContent, EN.settingsDenied)
    dom.node('settings-notify').click()
    await dom.flush()
    const reload = await pageDom(html, redesignModel(), { storage, notification: Notification })
    reload.node('settings-notify').click()
    await reload.flush()
    assert.equal(prompts, 1)
    assert.equal(storage.get('agent-board.notifications'), 'off')
  }
  const { servePage } = await sourceBoard()
  const phone = await pageDom(servePage(EN, 'synthetic', true), redesignModel())
  assert.equal(phone.node('settings-notifications').hidden, true)
  class InsecureNotification {
    static permission = 'denied'
    static async requestPermission() { throw Error('an insecure phone must not ask') }
  }
  const insecure = await pageDom(servePage(EN, 'synthetic', true), redesignModel(), { notification: InsecureNotification })
  assert.equal(insecure.node('settings-notifications').hidden, true)
})

test('the board script answers --version and rejects unknown flags without starting a server (#1275)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'board-flags-'))
  try {
    const script = join(dir, 'agent-board.mjs')
    const progress = join(dir, 'progress.md')
    writeFileSync(progress, '## Demo\n### Open task\n- [ ] Step\n')
    const baked = lang => `globalThis.AGENT_BOARD = ${JSON.stringify({ path: progress, lang })}\n${BOARD_SCRIPT}`
    const runScript = (args, lang = 'en') => {
      writeFileSync(script, baked(lang))
      return spawnSync(process.execPath, [script, ...args], {
        env: { ...process.env, HOME: dir, USERPROFILE: dir, CLAUDE_CONFIG_DIR: dir, LANG: lang === 'zh-TW' ? 'zh_TW.UTF-8' : lang === 'zh-CN' ? 'zh_CN.UTF-8' : 'C' },
        encoding: 'utf8',
        timeout: 15_000,
        windowsHide: true,
      })
    }
    const pkgVersion = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version
    for (const flag of ['--version', '-v', '--help']) {
      const ran = runScript(flag === '--help' ? ['--version', '--help'] : [flag])
      assert.equal(ran.status, 0, ran.stderr)
      assert.equal(ran.stdout, `agent-board ${pkgVersion}\n`)
      assert.equal(ran.stderr, '')
    }
    for (const [lang, expected] of [
      ['en', EN.boardUnknownFlag('--bogus')],
      ['zh-TW', ZH_TW.boardUnknownFlag('--bogus')],
      ['zh-CN', ZH_CN.boardUnknownFlag('--bogus')],
    ]) {
      const ran = runScript(['--bogus'], lang)
      assert.notEqual(ran.status, 0)
      assert.equal(ran.stdout, '')
      assert.equal(ran.stderr, `${expected}\n`)
      assert.ok(ran.stderr.includes('npx @wenyuchiou/agent-board --version') && ran.stderr.includes('--help'), ran.stderr)
    }
    for (const args of [['--days', '7', '--bogus'], ['--lan', '--bogus'], ['-x']]) {
      const ran = runScript(args)
      assert.notEqual(ran.status, 0)
      assert.equal(ran.stdout, '')
      assert.match(ran.stderr, /--bogus|-x/)
    }
    // Known display and plugin options and flag values still run cleanly without opening a page.
    const printed = runScript(['--print', '--quiet-board', '--no-color', '--theme', 'dark', '--project', '--bogus', '-h'])
    assert.equal(printed.status, 0, printed.stderr)
    // No server address or runtime files were written.
    assert.deepEqual(readdirSync(dir).sort(), ['agent-board.mjs', 'progress.md'])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('the answer picker labels its confirm button Copy when the agent cannot receive (#1268)', async () => {
  const { servePage } = await sourceBoard()
  for (const words of [EN, ZH_TW, ZH_CN]) {
    const html = servePage(words, 'synthetic')
    const copyModel = cardsModel()
    copyModel.asks[0] = { ...copyModel.asks[0], send: 'none', answers: ['Yes', 'No'] }
    const dom = await pageDom(html, copyModel)
    const card = cardWithKey(dom, 'ask')
    const button = pressWalk(card).find(node => node.className === 'answer-send')
    assert.ok(button)
    assert.equal(button.textContent, words.pgCopyChoice)
    assert.equal(button.getAttribute('aria-label'), words.pgCopyChoice)
    assert.equal(button.title, words.pgCopyChoice)
    assert.equal(button.getAttribute('data-copy'), '1')
    assert.notEqual(button.textContent, '↑')

    const sendModel = cardsModel()
    sendModel.asks[0] = { ...sendModel.asks[0], send: 'send', answers: ['Yes', 'No'] }
    const sendDom = await pageDom(html, sendModel)
    const sendBtn = pressWalk(cardWithKey(sendDom, 'ask')).find(node => node.className === 'answer-send')
    assert.ok(sendBtn)
    assert.equal(sendBtn.textContent, '↑')
    assert.equal(sendBtn.getAttribute('aria-label'), words.pgSendChoice)
    assert.equal(sendBtn.title, words.pgSendChoice)
    assert.equal(sendBtn.getAttribute('data-copy'), null)
  }
})

test('#1363: a waiting card keeps one hide button named answeredHide across Copy, Send, Queue and Cancel, and hiding shows only one working Show again button', async () => {
  const { servePage } = await sourceBoard()
  const insideClass = (node, cls) => {
    for (let cur = node; cur; cur = cur.parentNode) if (String(cur.className || '').split(' ').includes(cls)) return true
    return false
  }
  for (const s of [EN, ZH_TW, ZH_CN]) {
    const html = servePage(s, 'synthetic')
    const base = redesignModel()
    const cardButtons = (dom, key) => {
      const card = pressWalk(dom.node('board')).find(node => node.getAttribute?.('data-card-key') === key)
      assert.ok(card, `card ${key}`)
      return pressWalk(card).filter(node => node.tag === 'button')
    }

    // 1. One hide button per card, always answeredHide (never pgAnswered), moving between .more and .state.
    const agentLabel = s.agentNames.codex || 'Codex'
    for (const variant of [
      { key: 'copy-card', send: 'copy', where: 'none', delivery: undefined, line: undefined, action: 'copy', submitLabel: s.pgCopyAnswer },
      { key: 'send-card', send: 'send', where: 'pane-1', delivery: undefined, line: undefined, action: 'send', submitLabel: s.serveSend(agentLabel) },
      { key: 'queue-card', send: 'mailbox', where: 'mailbox', delivery: { id: 'c1', agent: 'codex', turn: 't1' }, line: 'chatOpen', action: 'queue', submitLabel: s.serveQueueNextOpen(agentLabel) },
    ]) {
      const model = {
        ...base,
        asks: [{
          ...base.asks[0],
          key: variant.key,
          agent: 'codex',
          send: variant.send,
          canHide: true,
          unhideKey: `hidden:${variant.key}`,
          where: variant.where,
          delivery: variant.delivery,
          line: variant.line,
          answers: ['Proceed', 'Skip'],
          isSending: false,
        }],
        hidden: [],
      }
      const dom = await pageDom(html, model, {
        copyAllowed: true,
        post: async request => {
          assert.equal(request.path, '/api/act')
          return { ok: true, json: async () => ({ ok: true, note: 'OK' }) }
        },
      })
      const checkHideState = (expectInState, label) => {
        const btns = cardButtons(dom, variant.key)
        const hides = btns.filter(btn => btn.textContent === s.answeredHide)
        assert.equal(hides.length, 1, `${label}: exactly one hide button`)
        assert.equal(btns.some(btn => btn.textContent === s.pgAnswered), false, `${label}: never pgAnswered`)
        assert.equal(insideClass(hides[0], 'state'), expectInState, `${label}: inside .state === ${expectInState}`)
        assert.equal(insideClass(hides[0], 'card-fold'), !expectInState, `${label}: inside .card-fold === ${!expectInState}`)
      }
      checkHideState(false, `${variant.key} initial`)
      const writeBtn = cardButtons(dom, variant.key).find(btn => btn.textContent === s.pgWriteOwn)
      assert.ok(writeBtn, `${variant.key}: write button`)
      writeBtn.click()
      checkHideState(false, `${variant.key} write`)
      const cancelBtn = cardButtons(dom, variant.key).find(btn => btn.textContent === s.pgCancel)
      cancelBtn.click()
      checkHideState(false, `${variant.key} cancel back to ask`)

      writeBtn.click()
      const card = pressWalk(dom.node('board')).find(node => node.getAttribute?.('data-card-key') === variant.key)
      const textarea = pressWalk(card).find(node => node.tag === 'textarea')
      textarea.value = 'Synthetic reply'
      const submitBtn = cardButtons(dom, variant.key).find(btn => btn.textContent === variant.submitLabel)
      assert.ok(submitBtn, `${variant.key}: submit button ${variant.submitLabel}`)
      submitBtn.click()
      await dom.settle()
      checkHideState(true, `${variant.key} after ${variant.action}`)
      await dom.redraw(model)
      checkHideState(true, `${variant.key} redraw while after`)
    }

    // 2. First Show again appears once (never duplicated in hiddenShelf while the active notice is shown), and works.
    let liveModel = {
      ...base,
      asks: [{ ...base.asks[0], key: 'ask-hide-1', text: 'Hide me once?', canHide: true, unhideKey: 'hidden:h1', isSending: false }],
      hidden: [],
    }
    const calls = []
    const hideDom = await pageDom(html, liveModel, {
      copyAllowed: true,
      currentModel: () => liveModel,
      post: async request => {
        calls.push(request)
        if (request.body.type === 'hide') {
          liveModel = {
            ...liveModel,
            asks: [],
            hidden: [{ key: 'hidden:h1', project: 'repo', agent: 'claude', task: 'Task 1', text: 'Hide me once?' }],
          }
          return { ok: true, json: async () => ({ ok: true, note: s.hidQuestion || 'Hidden' }) }
        }
        liveModel = {
          ...liveModel,
          asks: [{ ...base.asks[0], key: 'ask-hide-1', text: 'Hide me once?', canHide: true, unhideKey: 'hidden:h1', isSending: false }],
          hidden: [],
        }
        return { ok: true, json: async () => ({ ok: true, note: 'Shown again' }) }
      },
    })
    const hideBtn = cardButtons(hideDom, 'ask-hide-1').find(btn => btn.textContent === s.answeredHide)
    hideBtn.click()
    await hideDom.settle()
    const countShowAgain = dom => pressWalk(dom.node('board')).filter(node => node.tag === 'button' && node.textContent === s.showAgain)
    const shelfNode = dom => pressWalk(dom.node('board')).find(node => node.tag === 'section' && String(node.className || '').split(' ').includes('shelf') && node.textContent.includes(s.hiddenCount(1)))
    const shelfShowAgain = dom => pressWalk(shelfNode(dom)).filter(node => node.tag === 'button' && node.textContent === s.showAgain)

    assert.equal(countShowAgain(hideDom).length, 1, 'only one Show again button right after hiding')
    assert.equal(shelfShowAgain(hideDom).length, 0, 'no duplicate Show again in collapsed hidden shelf')
    const shelfToggle = pressWalk(shelfNode(hideDom)).find(node => node.tag === 'button' && String(node.className || '').includes('shelf-head'))
    assert.ok(shelfToggle, 'hidden shelf toggle')
    shelfToggle.click()
    assert.equal(countShowAgain(hideDom).length, 1, 'still one Show again button after opening hidden shelf')
    assert.equal(shelfShowAgain(hideDom).length, 0, 'no duplicate Show again in open hidden shelf')

    countShowAgain(hideDom)[0].click()
    await hideDom.settle()
    assert.deepEqual(calls.map(c => ({ key: c.body.key, type: c.body.type })), [
      { key: 'ask-hide-1', type: 'hide' },
      { key: 'hidden:h1', type: 'unhide' },
    ])

    // Reloading with hidden items renders Show again inside hiddenShelf as normal.
    const reloaded = await pageDom(html, {
      ...base,
      asks: [],
      hidden: [{ key: 'hidden:h1', project: 'repo', agent: 'claude', task: 'Task 1', text: 'Hide me once?' }],
    })
    assert.equal(shelfShowAgain(reloaded).length, 1, 'hidden shelf renders Show again when no active notice is present')
  }
})

test('busy or connected card shows one honest message status after Send instead of Sent above queued (#1362)', async () => {
  const { servePage } = await sourceBoard()
  const countMatches = (haystack, needle) => needle ? haystack.split(needle).length - 1 : 0
  const findCard = (dom, key) => pressWalk(dom.node('board')).find(node => node.getAttribute?.('data-card-key') === key)

  for (const s of [EN, ZH_TW, ZH_CN]) {
    const html = servePage(s, 'synthetic')
    const base = redesignModel()
    const replyText = 'Keep the old session cookie'
    const claudeName = s.agentNames.claude
    const codexName = s.agentNames.codex

    // 1. Claude card starts waiting (claudeSendNow), user clicks Write & Send, then receipt moves queued -> accepted -> acknowledged, and Take back restores ask mode.
    const claudeAsk = {
      ...base.asks[0],
      key: 'ask-busy-claude',
      agent: 'claude',
      send: 'connected',
      where: 'in Claude',
      line: 'now',
      lineText: s.claudeSendNow,
      delivery: { id: 'c-claude', turn: 't1', agent: 'claude' },
      canHide: true,
      unhideKey: 'hidden:c-claude',
      isSending: false,
      answers: ['Proceed'],
    }
    let currentClaude = { ...base, asks: [claudeAsk] }
    let lastMsgId = ''
    const claudeDom = await pageDom(html, currentClaude, {
      currentModel: () => currentClaude,
      post: async request => {
        if (request.path === '/api/act' && request.body.type === 'message') {
          lastMsgId = request.body.id
          // The board answers a press with the message's own status line.
          return { ok: true, json: async () => ({ ok: true, note: s.statusQueued(s.statusWhenNow) }) }
        }
        if (request.path === '/api/messages/dismiss') {
          currentClaude = { ...base, asks: [claudeAsk] }
          return { ok: true, json: async () => ({ ok: true }) }
        }
        return { ok: true, json: async () => ({ ok: true }) }
      },
    })
    assert.ok(shownWords(findCard(claudeDom, claudeAsk.key)).includes(s.claudeSendNow))

    pressWalk(findCard(claudeDom, claudeAsk.key)).find(n => n.tag === 'button' && n.textContent === s.pgWriteOwn).click()
    pressWalk(findCard(claudeDom, claudeAsk.key)).find(n => n.tag === 'textarea').value = replyText
    pressWalk(findCard(claudeDom, claudeAsk.key)).find(n => n.tag === 'button' && n.textContent === s.serveSend('Claude')).click()
    await claudeDom.settle()

    const afterSendWords = shownWords(findCard(claudeDom, claudeAsk.key))
    assert.equal(countMatches(afterSendWords, s.statusQueued(s.statusWhenNow)), 1, `right after Send: single queued status (${afterSendWords})`)
    assert.equal(afterSendWords.includes(s.claudeSendNow), false, 'pre-send line hides after Send')
    assert.equal(afterSendWords.includes(s.pgSentTo(claudeName, replyText)), false, 'never pgSentTo on connected card')

    currentClaude = {
      ...base,
      asks: [{ ...claudeAsk, line: 'stepEnd', lineText: s.claudeSendWorking, isSending: true, receipt: { id: lastMsgId, status: 'queued', text: replyText, when: '', shown: { state: 'queued', line: s.statusQueued(s.statusWhenStepEnd), tone: 'wait' } } }],
    }
    await claudeDom.redraw(currentClaude)
    const queuedWords = shownWords(findCard(claudeDom, claudeAsk.key))
    assert.equal(countMatches(queuedWords, s.statusQueued(s.statusWhenStepEnd)), 1, `queued receipt: one status line (${queuedWords})`)
    // The press's own Queued note is gone once the board's line is drawn: no second Queued beside it.
    assert.equal(countMatches(queuedWords, s.statusQueued(s.statusWhenNow)), 0, `queued receipt: no second Queued beside it (${queuedWords})`)
    assert.equal(queuedWords.includes(s.pgSentTo(claudeName, replyText)), false, 'no pgSentTo above queued receipt')
    assert.equal(queuedWords.includes(s.claudeSendNow), false, 'no stale claudeSendNow')
    assert.equal(pressWalk(findCard(claudeDom, claudeAsk.key)).filter(n => n.tag === 'button' && n.textContent === s.answeredHide).length, 1)

    // Take back restores the card back to ask mode cleanly.
    pressWalk(findCard(claudeDom, claudeAsk.key)).find(n => n.tag === 'button' && n.textContent === s.messageTakeBack).click()
    await claudeDom.settle()
    assert.ok(shownWords(findCard(claudeDom, claudeAsk.key)).includes(s.claudeSendNow), 'Take back restores ask view')

    // Send again via quick answer, then progress queued -> accepted -> acknowledged.
    selectAnswer(findCard(claudeDom, claudeAsk.key), 'Proceed').click()
    await claudeDom.settle()
    currentClaude = {
      ...base,
      asks: [{ ...claudeAsk, line: 'stepEnd', lineText: s.claudeSendWorking, receipt: { id: lastMsgId, status: 'accepted', text: 'Proceed', when: 'just now', shown: { state: 'delivered', line: s.statusDelivered('just now'), tone: 'done' } } }],
    }
    await claudeDom.redraw(currentClaude)
    const acceptedWords = shownWords(findCard(claudeDom, claudeAsk.key))
    assert.equal(countMatches(acceptedWords, s.statusDelivered('just now')), 1, `delivered once (${acceptedWords})`)
    assert.equal(acceptedWords.includes(s.claudeSendWorking), false, 'route note stays hidden on delivered receipt')
    assert.equal(acceptedWords.includes(s.pgSentTo(claudeName, 'Proceed')), false)
    assert.equal(pressWalk(findCard(claudeDom, claudeAsk.key)).filter(n => n.tag === 'button' && n.textContent === s.answeredHide).length, 1)

    currentClaude = {
      ...base,
      asks: [{ ...claudeAsk, line: 'now', lineText: s.claudeSendNow, receipt: { id: lastMsgId, status: 'acknowledged', reply: 'Done', text: 'Proceed', when: '', shown: { state: 'read', line: s.statusRead('Done'), tone: 'done' } } }],
    }
    await claudeDom.redraw(currentClaude)
    const repliedWords = shownWords(findCard(claudeDom, claudeAsk.key))
    assert.equal(countMatches(repliedWords, s.statusRead('Done')), 1, `replied once (${repliedWords})`)
    assert.equal(repliedWords.includes(s.statusDelivered('just now')), false)
    assert.equal(repliedWords.includes(s.claudeSendNow), false)
    assert.equal(repliedWords.includes(s.pgSentTo(claudeName, 'Proceed')), false)
    assert.equal(pressWalk(findCard(claudeDom, claudeAsk.key)).filter(n => n.tag === 'button' && n.textContent === s.answeredHide).length, 1)

    // 2. Busy stepEnd card for another agent (Codex): shows serveLineStepEnd once, never pgSentTo.
    const codexAsk = {
      ...base.asks[0],
      key: 'ask-busy-codex',
      agent: 'codex',
      send: 'connected',
      where: 'in Codex',
      line: 'stepEnd',
      lineText: s.serveLineStepEnd(codexName),
      delivery: { id: 'c-codex', turn: 't1', agent: 'codex' },
      canHide: true,
      isSending: false,
      answers: ['Ship it'],
    }
    let currentCodex = { ...base, asks: [codexAsk] }
    const codexDom = await pageDom(html, currentCodex, {
      currentModel: () => currentCodex,
      post: async request => {
        lastMsgId = request.body.id
        return { ok: true, json: async () => ({ ok: true, note: s.statusQueued(`${s.statusWhenStepEnd} · ${s.justNow}`) }) }
      },
    })
    selectAnswer(findCard(codexDom, codexAsk.key), 'Ship it').click()
    await codexDom.settle()
    const codexAfterSend = shownWords(findCard(codexDom, codexAsk.key))
    // One status after Send, the board's note; the route's own hint is not drawn beside it.
    assert.equal(countMatches(codexAfterSend, s.statusQueued(`${s.statusWhenStepEnd} · ${s.justNow}`)), 1, `busy codex after Send (${codexAfterSend})`)
    assert.equal(codexAfterSend.includes(s.serveLineStepEnd(codexName)), false, `no route hint beside the note (${codexAfterSend})`)
    assert.equal(codexAfterSend.includes(s.pgSentTo(codexName, 'Ship it')), false, 'never pgSentTo on busy stepEnd codex card')
    assert.equal(codexAfterSend.split(s.statusQueued(`${s.statusWhenStepEnd} · ${s.justNow}`)).join('').includes(s.messagesQueued), false, 'no redundant Queued line beside the note')

    currentCodex = {
      ...base,
      asks: [{ ...codexAsk, receipt: { id: lastMsgId, status: 'queued', line: 'stepEnd', isMailbox: true, shown: { state: 'queued', line: s.statusQueued(s.statusWhenStepEnd), tone: 'wait' } } }],
    }
    await codexDom.redraw(currentCodex)
    const codexReceiptWords = shownWords(findCard(codexDom, codexAsk.key))
    assert.equal(countMatches(codexReceiptWords, s.statusQueued(s.statusWhenStepEnd)), 1, `busy codex queued receipt (${codexReceiptWords})`)
    assert.equal(codexReceiptWords.includes(s.pgSentTo(codexName, 'Ship it')), false)
  }
})

test('a finished message seen only under a held press still frees its id, so the same words sent again are a new message (#1468)', async () => {
  const { servePage } = await sourceBoard()
  const html = servePage(EN, 'synthetic')
  const base = redesignModel()
  const ask = { ...base.asks[0], key: 'ask-held', agent: 'claude', send: 'connected', line: 'now', delivery: { id: 'c-held', turn: 't1', agent: 'claude' }, canHide: true, isSending: false, answers: ['Proceed'] }
  const ids = []
  let current = { ...base, asks: [ask] }
  const dom = await pageDom(html, current, {
    currentModel: () => current,
    post: async request => {
      if (request.path === '/api/act' && request.body.type === 'message') ids.push(request.body.id)
      return { ok: true, json: async () => ({ ok: true }) }
    },
  })
  const card = () => pressWalk(dom.node('board')).find(node => node.getAttribute?.('data-card-key') === ask.key)
  selectAnswer(card(), 'Proceed').click()
  await dom.settle()
  // The reply comes back and a newer receipt follows it, all while a press is held: nothing is drawn.
  dom.pointer('pointerdown', { pointerId: 1 })
  current = { ...base, asks: [{ ...ask, receipt: { id: ids[0], status: 'acknowledged', text: 'Proceed' } }] }
  await dom.redraw(current)
  // The press ends with no release seen (a move with no button), then the board draws the ask again.
  dom.pointer('pointermove', { pointerId: 1, buttons: 0 })
  current = { ...base, asks: [{ ...ask, line: 'stepEnd' }] }
  await dom.redraw(current)
  selectAnswer(card(), 'Proceed').click()
  await dom.settle()
  assert.equal(ids.length, 2)
  assert.notEqual(ids[1], ids[0])
})

test('serveModel reads a receiver claim from its stored receipt alone, live connection or not (#1335)', async () => {
  const { serveModel, buildView, parseProgress } = await sourceBoard()
  const now = Date.parse('2026-11-14T12:00:00Z')
  const text = [
    '## Work',
    '<!-- auto session=thread-1 agent=codex state=working updated=2026-11-14T12:00:00Z -->',
    '### Ship feature',
    '- [ ] Check status',
    '<!-- /auto session=thread-1 -->',
    '',
    '<!-- auto session=thread-2 agent=codex state=waiting updated=2026-11-14T12:00:00Z -->',
    '### Review PR',
    '- [?] Deploy now, OK?',
    '<!-- /auto session=thread-2 -->',
    '',
  ].join('\n')
  const view = buildView(parseProgress(text), [], null, now, 0, {}, EN)
  const firstRow = model => [...model.groups.flatMap(g => g.rows), ...model.idle, ...model.stopped][0]
  const baseMessage = {
    id: 'm1',
    target: 'conn-1',
    turn: 'turn-1',
    from: 'board',
    to: 'codex:thread-1',
    text: 'Continue',
    origin: 'local',
    status: 'uncertain',
    updated: now,
    reply: '',
    error: '',
    hops: 0,
    claimed: now,
  }
  const askMessage = { ...baseMessage, id: 'm2', target: 'conn-2', to: 'codex:thread-2', ...(view.waiting[0]?.questionId ? { answers: view.waiting[0].questionId } : {}) }
  const liveConnection = { id: 'conn-1', agent: 'codex', session: 'thread-1', surface: 'codex-app-server', turn: 'turn-1', expires: now + 60_000 }
  const askConnection = { id: 'conn-2', agent: 'codex', session: 'thread-2', surface: 'codex-app-server', turn: 'turn-1', expires: now + 60_000 }
  // A fresh claim reads Queued for 20 s after its last event (NOW_ROUTE_MS in hooks/message-status.ts), then Unsure, from
  // its stored receipt alone (#1843 answer 2): no live connection keeps it queued, so a lost /api/messages/poll response
  // whose receiver keeps renewing the same connection reads Unsure at 20 s, not queued until OPEN_LIMIT_MS.
  for (const connections of [[liveConnection, askConnection], []]) {
    for (const [probe, state] of [[now, 'queued'], [now + 16_000, 'queued'], [now + 20_000, 'unsure']]) {
      const model = serveModel(view, [], EN, new Set(), false, { connections: connections.map(one => ({ ...one, expires: probe + 60_000 })), messages: [baseMessage, askMessage] }, false, { now: probe, repoOf: () => null, versions: { board: '1.0.0', package: null } })
      const where = `at +${probe - now}ms, ${connections.length} connections`
      assert.equal(firstRow(model)?.receipt?.status, 'uncertain', where)
      assert.equal(firstRow(model)?.receipt?.shown?.state, state, where)
      assert.equal(model.asks[0]?.receipt?.shown?.state, state, `ask ${where}`)
    }
  }

  const cases = [
    { name: 'error', connections: [liveConnection], message: { ...baseMessage, error: 'ACK_MISSING' } },
    { name: 'disconnected', connections: [], message: { ...baseMessage, error: 'DISCONNECTED' } },
    { name: 'no connection', connections: [], message: baseMessage },
    { name: 'contested', connections: [{ ...liveConnection, contested: true }], message: baseMessage },
    { name: 'expired connection', connections: [{ ...liveConnection, expires: now }], message: baseMessage },
    { name: 'later uncertain receipt', connections: [liveConnection], message: { ...baseMessage, updated: now + 10 } },
    { name: 'mailbox claim', connections: [{ ...liveConnection, id: 'mailbox_' + 'a'.repeat(24) }], message: { ...baseMessage, target: 'mailbox_' + 'a'.repeat(24) } },
    { name: 'missing clock fails closed', connections: [liveConnection], message: baseMessage, now: 0 },
  ]
  for (const entry of cases) {
    const model = serveModel(view, [], EN, new Set(), false, { connections: entry.connections, messages: [entry.message] }, false, { now: entry.now ?? now, repoOf: () => null, versions: { board: '1.0.0', package: null } })
    assert.equal(firstRow(model)?.receipt?.status, 'uncertain', entry.name)
  }
})

test('a press held on a lost-result button survives a rebuild of the lost results (#1473)', async () => {
  const { servePage } = await sourceBoard()
  const html = servePage(EN, 'synthetic')
  const base = redesignModel()
  const askOne = { ...base.asks[0], key: 'ask-hide-1', text: 'Hide me first?', task: 'First plan', canHide: true, unhideKey: 'hidden:h1', isSending: false }
  const askTwo = { ...base.asks[0], key: 'ask-gone-2', text: 'Answer me later?', task: 'Second plan', isSending: false }
  let liveModel = { ...base, asks: [askOne, askTwo], hidden: [] }
  let boardExtra = {}
  const calls = []
  const dom = await pageDom(html, liveModel, {
    currentModel: () => liveModel,
    currentBoard: () => boardExtra,
    post: async request => {
      calls.push(request)
      if (request.body.type === 'hide') {
        const ask = liveModel.asks.find(one => one.key === request.body.key)
        liveModel = {
          ...liveModel,
          asks: liveModel.asks.filter(one => one.key !== request.body.key),
          hidden: [...liveModel.hidden, { key: ask.unhideKey, project: ask.project, agent: ask.agent, task: ask.task, text: ask.text }],
        }
        return { ok: true, json: async () => ({ ok: true, note: EN.hidQuestion || 'Hidden' }) }
      }
      liveModel = {
        ...liveModel,
        asks: [...liveModel.asks, askOne],
        hidden: liveModel.hidden.filter(one => one.key !== request.body.key),
      }
      return { ok: true, json: async () => ({ ok: true, note: 'Shown again' }) }
    },
  })
  const cardButtons = (key) => {
    const card = pressWalk(dom.node('board')).find(node => node.getAttribute?.('data-card-key') === key)
    assert.ok(card, `card ${key}`)
    return pressWalk(card).filter(node => node.tag === 'button')
  }
  const showAgainOf = label => {
    const found = pageLostResults(dom, label).flatMap(node => pressWalk(node).filter(one => one.tag === 'button' && one.textContent === EN.showAgain))
    assert.equal(found.length, 1, `${label}: exactly one Show again button`)
    return found[0]
  }
  // Hide the first ask: it leaves a lost result with its own Show again button.
  cardButtons('ask-hide-1').find(button => button.textContent === EN.answeredHide).click()
  await dom.settle()
  // The second ask's card leaves the board with no press of its own (a redraw drops it).
  liveModel = { ...liveModel, asks: [] }
  await dom.redraw(liveModel)
  await dom.settle()
  const firstShowAgain = showAgainOf('First plan')
  assert.ok(pressWalk(dom.node('board')).includes(firstShowAgain), 'the first lost card is drawn before the hold')
  // Hold a press on the first card's Show again, then let a background reply for the gone second card arrive.
  dom.pointer('pointerdown', { pointerId: 1 })
  boardExtra = { replies: [{ at: 2, note: 'Background answer', ok: true, key: 'ask-gone-2' }] }
  await dom.redraw(liveModel)
  await dom.settle()
  assert.ok(pressWalk(dom.node('board')).includes(firstShowAgain), 'the held button is not replaced by the rebuild')
  // Ending the hold runs the deferred rebuild: the first card is drawn again, now as a new button,
  // and the background reply's lost card appears beside it.
  dom.pointer('pointermove', { pointerId: 1, buttons: 0 })
  const rebuilt = showAgainOf('First plan')
  assert.notEqual(rebuilt, firstShowAgain, 'the deferred rebuild replaces the button only after the release')
  assert.ok(pageLostResults(dom, '').some(node => node.textContent.includes('Background answer')), 'the deferred rebuild draws the background reply')
  rebuilt.click()
  await dom.settle()
  assert.ok(calls.some(request => request.body.type === 'unhide' && request.body.key === 'hidden:h1'), 'the rebuilt first button still unhides its card')
})

test('a deferred lost-results rebuild keeps the focused copy field and its selection (#1473)', async () => {
  const { servePage } = await sourceBoard()
  const html = servePage(EN, 'synthetic')
  const base = redesignModel()
  const askCopy = { ...base.asks[0], key: 'ask-copy-1', text: 'Copy me?', task: 'Copy plan', command: 'echo synthetic-copy', canHide: true, isSending: false }
  const askTwo = { ...base.asks[0], key: 'ask-gone-2', text: 'Answer me later?', task: 'Second plan', isSending: false }
  let liveModel = { ...base, asks: [askCopy, askTwo], hidden: [] }
  let boardExtra = {}
  const dom = await pageDom(html, liveModel, {
    currentModel: () => liveModel,
    currentBoard: () => boardExtra,
  })
  const walk = node => [node, ...node.childNodes.flatMap(walk)]
  const copyField = () => walk(dom.node('board')).find(node => node.tag === 'textarea' && node.value === 'echo synthetic-copy')
  // The failed copy leaves a manual-copy textarea in the card's result slot.
  const copyButton = dom.buttons().find(button => button.textContent === EN.serveCopyCommand)
  assert.ok(copyButton, 'the copy command button is on the card')
  copyButton.click()
  await dom.settle()
  assert.ok(copyField(), 'the failed copy draws its textarea in the slot')
  // Both cards leave the board: the copy result becomes a lost result with its own copy field.
  liveModel = { ...liveModel, asks: [] }
  await dom.redraw(liveModel)
  await dom.settle()
  assert.ok(pageLostResults(dom, 'Copy plan'), 'the copy result leaves a lost card')
  const area = copyField()
  assert.ok(area, 'the lost card keeps the copy field')
  // Focus the lost copy field and select a range, then hold a press in it while a background reply for the
  // gone second card arrives.
  area.focus()
  area.setSelectionRange(2, 8)
  assert.equal(dom.active(), area, 'the copy field is focused before the hold')
  dom.pointer('pointerdown', { pointerId: 1 })
  boardExtra = { replies: [{ at: 2, note: 'Background answer', ok: true, key: 'ask-gone-2' }] }
  await dom.redraw(liveModel)
  await dom.settle()
  assert.ok(walk(dom.node('board')).includes(area), 'the held copy field is not replaced by the rebuild')
  assert.equal(dom.active(), area, 'the copy field stays focused under the hold')
  // Ending the hold runs the deferred rebuild: the copy field is drawn again, focused, with its selection.
  dom.pointer('pointermove', { pointerId: 1, buttons: 0 })
  const rebuilt = copyField()
  assert.ok(rebuilt, 'the deferred rebuild draws the copy field again')
  assert.notEqual(rebuilt, area, 'the deferred rebuild replaces the copy field only after the release')
  assert.equal(dom.active(), rebuilt, 'the rebuilt copy field is focused again')
  assert.equal(rebuilt.selectionStart, 2, 'the rebuilt copy field keeps the selection start')
  assert.equal(rebuilt.selectionEnd, 8, 'the rebuilt copy field keeps the selection end')
  assert.ok(pageLostResults(dom, '').some(node => node.textContent.includes('Background answer')), 'the deferred rebuild draws the background reply')
})

test('a page poll writes no question proof from its kept board while another writer has moved on (#254)', { timeout: 60_000 }, async () => {
  // The poll's kept copies never go stale on their own here: the folder watch is silent and the
  // stamps are checked once. The ledger is always read fresh, so the poll's question rewrite meets a
  // ledger written from a newer board than the one it kept: the race of a write landing between
  // the poll's reads of progress.md and of the ledger.
  const patched = guard => {
    let source = BOARD_SCRIPT
      .replace('watchedReads({ directories:', 'watchedReads({ watch: () => ({ on() {}, close() {}, unref() {} }), directories:')
      .replace('if (isPoll)\n    idleReads?.check();', 'if (isPoll && !globalThis.ARMED) {\n    globalThis.ARMED = true;\n    idleReads?.check();\n  }')
      .replace('var read = (file) => isKept() ?', 'var read = (file) => isKept() && !file.endsWith("progress-questions.json") ?')
    if (!guard) source = source.replace('isKeptChange = !isFreshRead;', 'isKeptChange = false;')
    assert.ok(source.includes('globalThis.ARMED') && source.includes('!file.endsWith("progress-questions.json")') && (guard || source.includes('isKeptChange = false;')))
    return source
  }
  const run = async guard => {
    const board = await page('', {}, [], undefined, patched(guard))
    try {
      const ledger = () => { try { return readFileSync(join(board.dir, 'progress-questions.json'), 'utf8') } catch { return '' } }
      const retired = () => readdirSync(board.dir).filter(name => name.startsWith('progress-questions-retired-')).sort()
      // The first board's ask is recorded, and the poll keeps that board.
      for (let n = 0; n < 20 && !ledger().includes('Redis or Memcached?'); n += 1) { await board.call('GET', '/api/board'); await delay(300) }
      assert.ok(ledger().includes('Redis or Memcached?'), ledger())
      // Polls until one writes nothing, so what the last one read stays kept.
      for (let n = 0; n < 5; n += 1) { await board.call('GET', '/api/board'); await delay(300) }
      // Another board process sees a newer board with a second ask and records it.
      const newer = `${readFileSync(board.path, 'utf8')}\n## Synthetic newer\n<!-- auto session=d4e5f6a7 agent=codex state=waiting updated=${new Date(Date.now() - 60000).toISOString().replace(/\.\d{3}Z$/, 'Z')} -->\n### Newer work\n- [?] Ship the newer gateway?\n<!-- /auto session=d4e5f6a7 -->\n`
      writeFileSync(board.path, newer)
      const script = join(board.dir, 'other-board.mjs')
      writeFileSync(script, `globalThis.AGENT_BOARD = ${JSON.stringify({ path: board.path, lang: 'en' })}\n${BOARD_SCRIPT}`)
      const otherRun = join(board.dir, 'other-run')
      mkdirSync(otherRun, { mode: 0o700 })
      const other = spawn(process.execPath, [script, '--serve-child'], { env: { ...process.env, CLAUDE_PROGRESS_FILE: '', HOME: board.dir, USERPROFILE: board.dir, NO_COLOR: '1', XDG_RUNTIME_DIR: otherRun }, stdio: ['ignore', 'pipe', 'pipe'] })
      try {
        const url = await new Promise((done, fail) => {
          let out = ''
          other.stdout.setEncoding('utf8')
          other.stdout.on('data', chunk => { out += chunk; if (out.includes('\n')) done(new URL(out.split('\n')[0].trim())) })
          other.once('exit', code => fail(new Error(`the other board exited with ${code}`)))
        })
        const otherPoll = () => fetch(new URL('/api/board', `http://127.0.0.1:${url.port}`), { headers: { 'x-board-token': url.searchParams.get('t') } }).then(response => response.text())
        for (let n = 0; n < 20 && !ledger().includes('Ship the newer gateway?'); n += 1) { await otherPoll(); await delay(300) }
        assert.ok(ledger().includes('Ship the newer gateway?'), ledger())
      } finally {
        other.kill()
        await new Promise(done => other.exitCode !== null ? done() : other.once('exit', done))
      }
      const before = retired()
      await board.call('GET', '/api/board')
      return { added: retired().filter(name => !before.includes(name)), ledger: ledger() }
    } finally { await board.close() }
  }
  const guarded = await run(true)
  assert.deepEqual(guarded.added, [], 'a poll must not retire a question of the newer board from its kept copy')
  // Without the guard the same poll retires the newer board's ask: the case the guard is for.
  const unguarded = await run(false)
  assert.ok(unguarded.added.length > 0, `the unguarded poll retired nothing, so this test no longer meets the race: ${unguarded.ledger}`)
})
