import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import nodeTest from 'node:test'
import { BOARD_SCRIPT } from '../hooks/board-script.ts'
import { partTest } from '../scripts/ci-impact.mjs'

// Each Windows board part runs its share of these tests (#2537 made the file 145 s, see selfPartedTests in scripts/ci-impact.mjs).
const test = partTest(nodeTest)

registerHooks({ resolve(specifier, context, next) {
  try { return next(specifier, context) } catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND' || !specifier.startsWith('.')) throw error
    return next(`${specifier}.ts`, context)
  }
} })

const { scanBlocks, takeManualDone, takeTasks, linesOf } = await import('../hooks/blocks.ts')
const { blockId } = await import('../hooks/inbox.ts')

const NOW = Date.parse('2026-12-10T12:00:00Z')
const REGION = [
  '## demo',
  '<!-- auto session=aaaa0001 agent=antigravity state=waiting updated=2026-12-10T11:55:00Z -->',
  '### Task A (open)',
  '- [x] one',
  '- [ ] two',
  '### Task B (done)',
  '- [x] one',
  '### Task C (done)',
  '- [x] one',
  '### Own task of the block (done)',
  '- [x] one',
  '<!-- /auto session=aaaa0001 -->',
  '',
].join('\n')

// A marker line is never moved alone: every `auto` open line that stays still has its close line.
const isBalanced = text => {
  const lines = linesOf(text)
  const opens = lines.filter(line => /^<!--\s*auto\s/.test(line)).length
  const closes = lines.filter(line => /^<!--\s*\/auto\b/.test(line)).length
  return opens === closes
}

test('#2500: archiving finished hand-kept tasks never moves a closing auto line without its opening line', () => {
  const out = takeManualDone(REGION, NOW, () => undefined, undefined, true)
  assert.ok(isBalanced(out.text), `markers split: ${JSON.stringify(out.text)}`)
  assert.ok(out.entries.every(entry => !/<!--\s*\/?auto\b/.test(entry)), 'an archive entry holds a marker line')
  assert.equal(scanBlocks(linesOf(out.text)).every(span => span.isClosed), true)
})

// A preload for a board a test starts with `faults`: it logs every file replace, and after a replace of the file named in
// the fault file it makes the next read of that file fail once, as a disk that took the write but could not be read.
const FAULT_PRELOAD = `
const fs = require('node:fs'), { syncBuiltinESMExports } = require('node:module'), { basename } = require('node:path')
const realRename = fs.renameSync, realRead = fs.readFileSync, realExists = fs.existsSync, realAppend = fs.appendFileSync, realUnlink = fs.unlinkSync, realWrite = fs.writeFileSync
let broken = null
fs.renameSync = function (from, to, ...rest) {
  // While the journal's lock file exists, the journal cannot be replaced: a disk that is busy, as a lock another process holds.
  const lock = process.env.JOURNAL_FAIL
  if (lock && realExists(lock) && /-journal-/.test(basename(String(to)))) {
    realAppend(lock + '.log', 'x\\n')
    throw Object.assign(new Error('EBUSY: injected journal lock'), { code: 'EBUSY' })
  }
  const out = realRename.call(this, from, to, ...rest)
  if (process.env.RENAME_LOG) realAppend(process.env.RENAME_LOG, basename(String(to)) + '\\n')
  const fault = process.env.FAULT_FILE
  if (fault && realExists(fault)) {
    let name = ''
    try { name = JSON.parse(realRead(fault, 'utf8')).name } catch {}
    let replaceWith, into
    try { ({ replaceWith, into } = JSON.parse(realRead(fault, 'utf8'))) } catch {}
    if (name && basename(String(to)) === name) {
      try { realUnlink(fault) } catch {}
      // Another writer's file lands right after the replace, before it is read back: in the replaced file, or in \`into\`.
      if (typeof replaceWith === 'string') realWrite(typeof into === 'string' ? into : String(to), replaceWith)
      else broken = String(to)
    }
  }
  return out
}
fs.readFileSync = function (file, ...rest) {
  if (broken !== null && String(file) === broken) { broken = null; throw Object.assign(new Error('EIO: injected read-back failure'), { code: 'EIO' }) }
  return realRead.call(this, file, ...rest)
}
syncBuiltinESMExports()
`

// The page's Done icon sends the rows it shows (key and fingerprint); the board archives those and no others.
// The network address is a made-up one that listens on the loopback, as the queued-count tests do.
const LAN_ADDRESS = '192.168.42.2'
const LAN_PRELOAD = `const os = require('node:os'), { Server } = require('node:net')
os.networkInterfaces = () => ({ synthetic: [{ address: '${LAN_ADDRESS}', family: 'IPv4', internal: false }] })
const listen = Server.prototype.listen
Server.prototype.listen = function (...args) { if (args[1] === '${LAN_ADDRESS}') args[1] = '127.0.0.1'; return Reflect.apply(listen, this, args) }
`
const startBoard = async (initial, options = {}) => {
  const dir = mkdtempSync(join(tmpdir(), 'board-scope-'))
  const run = join(dir, 'run')
  mkdirSync(run, { mode: 0o700 })
  const path = join(dir, 'progress.md')
  writeFileSync(path, initial)
  const script = join(dir, 'agent-board.mjs')
  // With `clock`, the board's time is read from a file the test sets (`setClock`), so a test can move it across a month.
  const clockFile = join(dir, 'clock.txt')
  const now = options.clock ? `() => { try { return Number(readTestClock(${JSON.stringify(clockFile)}, 'utf8')) || ${NOW} } catch { return ${NOW} } }` : `() => ${NOW}`
  writeFileSync(script, `${options.clock ? "import { readFileSync as readTestClock } from 'node:fs'\n" : ''}globalThis.AGENT_BOARD = ${JSON.stringify({ path, lang: 'en' })}\nDate.now = ${now}\n${BOARD_SCRIPT}`)
  const faultFile = join(dir, 'fault.json'), renameLog = join(dir, 'renames.log'), journalLock = join(dir, 'journal-lock')
  const preloads = [...(options.faults ? ['faults.cjs'] : []), ...(options.lan ? ['lan.cjs'] : [])]
  const nodeOptions = {
    ...(preloads.length > 0 ? { NODE_OPTIONS: preloads.map(name => `--require=${join(dir, name).replace(/\\/g, '/')}`).join(' ') } : {}),
    ...(options.faults ? { FAULT_FILE: faultFile, RENAME_LOG: renameLog, JOURNAL_FAIL: journalLock } : {}),
  }
  if (options.faults) writeFileSync(join(dir, 'faults.cjs'), FAULT_PRELOAD)
  if (options.lan) writeFileSync(join(dir, 'lan.cjs'), LAN_PRELOAD)
  const child = spawn(process.execPath, [script, '--serve-child'], {
    env: { ...process.env, ...nodeOptions, CLAUDE_PROGRESS_FILE: '', HOME: dir, USERPROFILE: dir, TEMP: dir, TMP: dir, APPDATA: dir, LOCALAPPDATA: dir, NO_COLOR: '1', AGENT_BOARD_TEST_PID: String(process.pid), XDG_RUNTIME_DIR: run },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const exited = new Promise(done => child.once('exit', code => done(code)))
  const url = await new Promise((resolve, reject) => {
    let out = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', chunk => { out += chunk; if (out.includes('\n')) resolve(new URL(out.split('\n')[0].trim())) })
    exited.then(code => reject(new Error(`the server exited with ${code}`)))
  })
  const port = Number(url.port), token = url.searchParams.get('t')
  const callAt = (port, host, token) => (method, target, body) => new Promise((resolve, reject) => {
    const headers = { host: `${host}:${port}`, 'x-board-token': token, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }
    const req = request({ host: '127.0.0.1', port, method, path: target, headers, agent: false }, res => {
      let data = ''
      res.setEncoding('utf8')
      res.on('data', chunk => { data += chunk })
      res.on('end', () => resolve({ status: res.statusCode, body: data, json: () => JSON.parse(data) }))
    })
    req.setTimeout(8000, () => req.destroy(new Error('request timed out')))
    req.on('error', reject)
    req.end(body === undefined ? undefined : JSON.stringify(body))
  })
  const call = callAt(port, '127.0.0.1', token)
  // The board takes its first look at progress.md just after it prints its address. A write the test makes before that look
  // is in the look, and with the test's frozen clock the board never reads the file again, so a test waiting for that read
  // times out (#2537's test on busy Linux runners). The server answers only once its start has returned: an answer means the
  // look was taken. A ping is not a page asking, so it does not hold up the keep loop.
  assert.equal((await call('GET', '/api/ping')).status, 200)
  // The page a phone opens on the local network: the board script opens it, and its requests go to its own address and token.
  const lanCall = async (method, target, body) => {
    const opened = await call('POST', '/api/lan', { address: LAN_ADDRESS })
    assert.equal(opened.status, 200, opened.body)
    const phone = new URL(opened.json().url)
    return callAt(Number(phone.port), phone.hostname, phone.searchParams.get('t'))(method, target, body)
  }
  const rowOf = async title => {
    const model = (await call('GET', '/api/board?shelves=all')).json().model
    return [...model.groups.flatMap(group => group.rows), ...model.stopped].find(row => row.title === title)
  }
  const close = async () => {
    try { if (child.exitCode === null) await call('POST', '/api/close', {}).catch(() => undefined) } finally {
      if (child.exitCode === null) child.kill()
      await Promise.race([exited, new Promise(done => setTimeout(done, 3000))])
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
  }
  // The next replace of `name` is read back with an error, once (an injected disk fault after the rename went through).
  const failReadBack = name => writeFileSync(faultFile, JSON.stringify({ name }))
  // The next replace of `name` is followed at once by another writer's `text`, before the board reads it back. With `into`,
  // the other writer writes that file instead: after the archive is written, the progress file changes before it is replaced.
  const writeAfter = (name, text, into) => writeFileSync(faultFile, JSON.stringify({ name, replaceWith: text, ...(into === undefined ? {} : { into }) }))
  // While on, every replace of the month's journal fails; `journalFailures` counts the replaces it refused.
  const lockJournal = isOn => (isOn ? writeFileSync(journalLock, '') : rmSync(journalLock, { force: true }))
  const journalFailures = () => (existsSync(`${journalLock}.log`) ? readFileSync(`${journalLock}.log`, 'utf8').split('\n').filter(Boolean).length : 0)
  const renamesOf = name => (existsSync(renameLog) ? readFileSync(renameLog, 'utf8').split('\n') : []).filter(one => one === name).length
  const rowsOf = async title => {
    const model = (await call('GET', '/api/board?shelves=all')).json().model
    return [...model.groups.flatMap(group => group.rows), ...model.finished, ...model.recent, ...model.stopped].filter((row, at, all) => row.title === title && all.findIndex(one => one.key === row.key) === at)
  }
  const setClock = ms => writeFileSync(clockFile, String(ms))
  return { dir, path, call, lanCall, rowOf, rowsOf, failReadBack, writeAfter, renamesOf, lockJournal, journalFailures, setClock, close }
}
const ended = (session, title) => `<!-- auto session=${session} agent=codex state=ended updated=2026-12-10T11:50:00Z -->\n### ${title}\n- [x] First step\n- [ ] Finish synthetic report\n<!-- /auto session=${session} -->\n`

test('#2499: archiving the rows a project-filtered Done section shows leaves other projects alone and offers Undo', { timeout: 40_000 }, async () => {
  const initial = `# Progress\n\n## alpha\n${ended('a1110001', 'Alpha one')}\n${ended('a1110002', 'Alpha two')}\n## beta\n${ended('b2220001', 'Beta one')}\n`
  const board = await startBoard(initial)
  try {
    const before = readFileSync(board.path, 'utf8')
    const shown = await Promise.all(['Alpha one', 'Alpha two'].map(async title => { const row = await board.rowOf(title); assert.ok(row && row.canArchive, title); return { key: row.key, fp: row.fp } }))
    const pressed = await board.call('POST', '/api/archive-shown', { rows: shown })
    assert.equal(pressed.status, 200, pressed.body)
    const after = readFileSync(board.path, 'utf8')
    assert.ok(!after.includes('Alpha one') && !after.includes('Alpha two'), 'a shown row stayed')
    assert.ok(after.includes('Beta one'), 'a row the section did not show was archived')
    assert.equal(pressed.json().canUndo, true)
    const undone = await board.call('POST', '/api/undo', { token: pressed.json().undoToken })
    assert.equal(undone.status, 200, undone.body)
    assert.equal(readFileSync(board.path, 'utf8'), before)
  } finally { await board.close() }
})

test('#2499: Undo of a bulk archive that holds a twin pair (one row, two blocks) restores both files byte for byte', { timeout: 40_000 }, async () => {
  const older = '<!-- auto session=aa112233 agent=codex resume=tok-twin-1 state=ended updated=2026-12-10T11:45:00Z -->\n### Twin task\n- [x] First twin step\n- [ ] Open twin\n<!-- /auto session=aa112233 -->'
  const newer = '<!-- auto session=bb445566 agent=codex resume=tok-twin-1 state=ended updated=2026-12-10T11:50:00Z -->\n### Twin task\n- [x] First twin step\n- [x] Second twin step\n- [ ] Finish twin\n<!-- /auto session=bb445566 -->'
  const board = await startBoard(`# Progress\n\n## alpha\n${ended('c3330001', 'Solo one')}\n## beta\n${older}\n\n## gamma\n${newer}\n`)
  try {
    const before = readFileSync(board.path, 'utf8')
    const shown = []
    for (const title of ['Solo one', 'Twin task']) { const row = await board.rowOf(title); assert.ok(row && row.canArchive, title); shown.push({ key: row.key, fp: row.fp }) }
    const pressed = await board.call('POST', '/api/archive-shown', { rows: shown })
    assert.equal(pressed.status, 200, pressed.body)
    const after = readFileSync(board.path, 'utf8')
    assert.ok(!after.includes('Twin task') && !after.includes('Solo one'), after)
    assert.equal(pressed.json().canUndo, true)
    const archive = join(board.dir, 'progress-archive-2026-12.md')
    const undone = await board.call('POST', '/api/undo', { token: pressed.json().undoToken })
    assert.equal(undone.status, 200, undone.body)
    assert.equal(readFileSync(board.path, 'utf8'), before)
    const left = existsSync(archive) ? readFileSync(archive, 'utf8') : ''
    assert.ok(!left.includes('Twin task') && !left.includes('Solo one'), left)
  } finally { await board.close() }
})

// Review round on #2512: the findings the first two commits left open.
const manual = (title, steps) => `### ${title}\n${steps.map(step => `- [${step}] step`).join('\n')}\n`

test('#2499: a bulk press resolves each row against the file as the earlier rows left it, so a same-titled open task in another project stays', { timeout: 40_000 }, async () => {
  const initial = `# Progress\n\n## alpha\n${manual('First', ['x', 'x'])}\n## beta\n${manual('Target', ['x', 'x'])}\n## gamma\n${manual('Target', [' '])}`
  const board = await startBoard(initial)
  try {
    const shown = []
    for (const [project, title] of [['alpha', 'First'], ['beta', 'Target']]) {
      const model = (await board.call('GET', '/api/board?shelves=all')).json().model
      const row = [...model.groups.filter(group => group.project === project).flatMap(group => group.rows), ...model.finished, ...model.recent, ...model.stopped].find(one => one.title === title && (one.project ?? project) === project)
      assert.ok(row && row.canArchive, `${project}/${title}: ${JSON.stringify(Object.keys(model))}`)
      shown.push({ key: row.key, fp: row.fp })
    }
    const pressed = await board.call('POST', '/api/archive-shown', { rows: shown })
    assert.equal(pressed.status, 200, pressed.body)
    const after = readFileSync(board.path, 'utf8')
    assert.match(after, /## gamma\n### Target\n- \[ \] step/, `the open gamma task moved: ${after}`)
    assert.ok(!after.includes('## beta'), `beta's finished task stayed: ${after}`)
  } finally { await board.close() }
})

const twoRows = async (board, titles) => {
  const shown = []
  for (const title of titles) { const row = await board.rowOf(title); assert.ok(row && row.canArchive, title); shown.push({ key: row.key, fp: row.fp }) }
  return shown
}

test('#2499: Undo of a bulk archive refuses, as a single Undo does, when its newest archive entry was edited and an identical older entry exists', { timeout: 60_000 }, async () => {
  const initial = `# Progress\n\n## alpha\n${ended('a1110001', 'Same one')}\n${ended('a1110002', 'Same two')}\n`
  const board = await startBoard(initial)
  const archive = join(board.dir, 'progress-archive-2026-12.md')
  try {
    const shown = await twoRows(board, ['Same one', 'Same two'])
    const first = await board.call('POST', '/api/archive-shown', { rows: shown })
    assert.equal(first.status, 200, first.body)
    const older = readFileSync(archive, 'utf8')
    const undone = await board.call('POST', '/api/undo', { token: first.json().undoToken })
    assert.equal(undone.status, 200, undone.body)
    // The same two tasks again, with the earlier copies of both entries still in the archive file.
    writeFileSync(archive, older)
    const second = await board.call('POST', '/api/archive-shown', { rows: await twoRows(board, ['Same one', 'Same two']) })
    assert.equal(second.status, 200, second.body)
    const both = readFileSync(archive, 'utf8')
    const at = both.lastIndexOf('Finish synthetic report')
    writeFileSync(archive, `${both.slice(0, at)}Finish edited report${both.slice(at + 'Finish synthetic report'.length)}`)
    const edited = readFileSync(archive, 'utf8')
    const progress = readFileSync(board.path, 'utf8')
    const refused = await board.call('POST', '/api/undo', { token: second.json().undoToken })
    assert.equal(refused.status, 409, refused.body)
    assert.equal(readFileSync(board.path, 'utf8'), progress, 'a refused Undo changed the progress file')
    assert.equal(readFileSync(archive, 'utf8'), edited, 'a refused Undo changed the archive file')
  } finally { await board.close() }
})

test('#2499: a bulk archive that lands in a second 1 MB archive part (one part for the whole press) still offers Undo and puts both files back', { timeout: 60_000 }, async () => {
  const board = await startBoard(`# Progress\n\n## alpha\n${ended('a1110001', 'Part one')}\n${ended('a1110002', 'Part two')}\n`)
  const month = join(board.dir, 'progress-archive-2026-12.md')
  try {
    writeFileSync(month, `# Archive\n\n${'x'.repeat(1024 * 1024)}`)
    const before = readFileSync(board.path, 'utf8')
    const pressed = await board.call('POST', '/api/archive-shown', { rows: await twoRows(board, ['Part one', 'Part two']) })
    assert.equal(pressed.status, 200, pressed.body)
    assert.ok(readdirSync(board.dir).filter(name => /^progress-archive-2026-12.*\.md$/.test(name)).length >= 2, 'the press did not cross into a second part')
    assert.equal(pressed.json().canUndo, true, pressed.body)
    const undone = await board.call('POST', '/api/undo', { token: pressed.json().undoToken })
    assert.equal(undone.status, 200, undone.body)
    assert.equal(readFileSync(board.path, 'utf8'), before)
    for (const name of readdirSync(board.dir).filter(one => /^progress-archive-2026-12.*\.md$/.test(one))) assert.ok(!/Part (one|two)/.test(readFileSync(join(board.dir, name), 'utf8')), name)
  } finally { await board.close() }
})

test('#2499: a row that cannot be archived is named in the answer and the rows that moved keep their Undo', { timeout: 40_000 }, async () => {
  const board = await startBoard(`# Progress\n\n## alpha\n${ended('a1110001', 'Moves fine')}\n${ended('a1110002', 'Changed meanwhile')}\n`)
  try {
    const before = readFileSync(board.path, 'utf8')
    const [good, other] = await twoRows(board, ['Moves fine', 'Changed meanwhile'])
    const pressed = await board.call('POST', '/api/archive-shown', { rows: [good, { key: other.key, fp: 'stale-fingerprint' }] })
    assert.equal(pressed.status, 200, pressed.body)
    assert.match(pressed.json().note, /Changed meanwhile/, 'the answer does not name the row that stayed')
    assert.equal(pressed.json().canUndo, true)
    const undone = await board.call('POST', '/api/undo', { token: pressed.json().undoToken })
    assert.equal(undone.status, 200, undone.body)
    assert.equal(readFileSync(board.path, 'utf8'), before)
  } finally { await board.close() }
})

test('#2499: a selection over the 500-row limit is refused before anything is written', { timeout: 40_000 }, async () => {
  const board = await startBoard(`# Progress\n\n## alpha\n${ended('a1110001', 'Only real row')}\n`)
  try {
    const before = readFileSync(board.path, 'utf8')
    const [real] = await twoRows(board, ['Only real row'])
    const rows = [real, ...Array.from({ length: 500 }, (_, i) => ({ key: `alpha::none${i}`, fp: 'x' }))]
    const pressed = await board.call('POST', '/api/archive-shown', { rows })
    assert.ok(pressed.status >= 400, pressed.body)
    assert.ok(typeof pressed.json().note === 'string' && pressed.json().note !== '', 'no note for the page to show')
    assert.equal(readFileSync(board.path, 'utf8'), before, 'a refused selection still wrote')
  } finally { await board.close() }
})

test('#2499: a selection within the 500-row limit whose long titles make it larger than 64 KB is answered, and its rows move (Greptile on #2534)', { timeout: 40_000 }, async () => {
  const board = await startBoard(`# Progress\n\n## alpha\n${ended('a1110001', 'Only real row')}\n`)
  try {
    const [real] = await twoRows(board, ['Only real row'])
    // A row's key holds its task's title, so 500 rows of 120-character titles pass the 64 KB other requests are held to.
    const rows = [real, ...Array.from({ length: 499 }, (_, i) => ({ key: `alpha::${'Long synthetic finished task title '.repeat(4).slice(0, 120)} ${i}`, fp: 'f'.repeat(64) }))]
    assert.ok(JSON.stringify({ rows }).length > 64 * 1024, 'the selection is not larger than 64 KB')
    const pressed = await board.call('POST', '/api/archive-shown', { rows })
    assert.equal(pressed.status, 200, pressed.body)
    assert.ok(!readFileSync(board.path, 'utf8').includes('Only real row'), 'the real row was not archived')
  } finally { await board.close() }
})

test('#2499: a 500-row selection under a long project heading, over 1 MB, is answered, and its rows move (Codex on #2534)', { timeout: 40_000 }, async () => {
  const heading = `[alpha](https://example.com/${'a'.repeat(2200)})`
  const board = await startBoard(`# Progress\n\n## ${heading}\n${ended('a1110001', 'Only real row')}\n`)
  try {
    const [real] = await twoRows(board, ['Only real row'])
    // Every row's key repeats its project heading, so short titles under one long heading pass 1 MB.
    const project = real.key.split('::')[0]
    assert.ok(project.length > 2000, real.key.slice(0, 80))
    const rows = [real, ...Array.from({ length: 499 }, (_, i) => ({ key: `${project}::Short title ${i}`, fp: 'f'.repeat(64) }))]
    assert.ok(JSON.stringify({ rows }).length > 1024 * 1024, 'the selection is not larger than 1 MB')
    const pressed = await board.call('POST', '/api/archive-shown', { rows })
    assert.equal(pressed.status, 200, pressed.body)
    assert.ok(!readFileSync(board.path, 'utf8').includes('Only real row'), 'the real row was not archived')
  } finally { await board.close() }
})

test('#2499: a selection larger than its budget is answered with a note, not a dropped connection, and nothing is written (Codex on #2534)', { timeout: 40_000 }, async () => {
  const board = await startBoard(`# Progress\n\n## alpha\n${ended('a1110001', 'Only real row')}\n`)
  try {
    const before = readFileSync(board.path, 'utf8')
    const [real] = await twoRows(board, ['Only real row'])
    const rows = [real, ...Array.from({ length: 499 }, (_, i) => ({ key: `alpha::${'x'.repeat(9000)} ${i}`, fp: 'f'.repeat(64) }))]
    assert.ok(JSON.stringify({ rows }).length > 4 * 1024 * 1024, 'the selection is not larger than 4 MB')
    const pressed = await board.call('POST', '/api/archive-shown', { rows })
    assert.equal(pressed.status, 413, pressed.body)
    const note = pressed.json().note
    assert.ok(typeof note === 'string' && note !== '' && !note.includes('500'), `the note does not say the selection is too large: ${note}`)
    assert.equal(readFileSync(board.path, 'utf8'), before, 'a refused selection still wrote')
  } finally { await board.close() }
})

test('#2499: the page on the local network keeps the 64 KB budget: a larger selection from it is refused with a note, and nothing is written (Codex on #2534)', { timeout: 40_000 }, async () => {
  const board = await startBoard(`# Progress\n\n## alpha\n${ended('a1110001', 'Only real row')}\n`, { lan: true })
  try {
    const before = readFileSync(board.path, 'utf8')
    const [real] = await twoRows(board, ['Only real row'])
    const rows = [real, ...Array.from({ length: 499 }, (_, i) => ({ key: `alpha::${'Long synthetic finished task title '.repeat(4).slice(0, 120)} ${i}`, fp: 'f'.repeat(64) }))]
    assert.ok(JSON.stringify({ rows }).length > 64 * 1024, 'the selection is not larger than 64 KB')
    const pressed = await board.lanCall('POST', '/api/archive-shown', { rows })
    assert.equal(pressed.status, 413, pressed.body)
    assert.ok(typeof pressed.json().note === 'string' && pressed.json().note !== '', 'no note for the page to show')
    assert.equal(readFileSync(board.path, 'utf8'), before, 'a refused selection from the network page still wrote')
  } finally { await board.close() }
})

test('#2500: a block that holds other tasks is archived whole or not at all: its hand-kept tasks are not taken out one by one', () => {
  const out = takeManualDone(REGION, NOW, () => undefined, undefined, true)
  assert.deepEqual(out.entries, [])
  assert.equal(out.text, REGION)
})

test('#2500: a closing auto line that matches no opening line does not end a hand-kept task: the task moves whole', () => {
  const text = '## demo\n### Stray task\n- [x] first step\n<!-- /auto session=zzzz9999 -->\n- [x] second step\n'
  const out = takeManualDone(text, NOW, () => undefined, undefined, true)
  assert.equal(out.entries.length, 1)
  assert.ok(out.entries[0].includes('first step') && out.entries[0].includes('second step'), JSON.stringify(out.entries))
  assert.ok(!out.text.includes('second step'), `a step stayed behind as an unnamed task: ${JSON.stringify(out.text)}`)
})

// Review round 3 on #2512: one press reads once, writes each file once and keeps one Undo.
const keyed = rows => rows.map(row => { assert.ok(row && row.canArchive, JSON.stringify(row)); return { key: row.key, fp: row.fp } })
const ARCHIVE = 'progress-archive-2026-12.md'
const entriesLeft = (board, pattern) => (existsSync(join(board.dir, ARCHIVE)) ? readFileSync(join(board.dir, ARCHIVE), 'utf8') : '').match(pattern)?.length ?? 0

test('two finished same-title tasks in one project both archive in one press (#2499)', { timeout: 40_000 }, async () => {
  const board = await startBoard(`# Progress\n\n## alpha\n### Target\n- [x] first copy\n\n### Target\n- [x] second copy\n\n### Keep me\n- [ ] open\n`)
  try {
    const before = readFileSync(board.path, 'utf8')
    const rows = await board.rowsOf('Target')
    assert.equal(rows.length, 2)
    const pressed = await board.call('POST', '/api/archive-shown', { rows: keyed(rows) })
    assert.equal(pressed.status, 200, pressed.body)
    assert.doesNotMatch(pressed.json().note, /not archived|沒有封存/, pressed.json().note)
    const after = readFileSync(board.path, 'utf8')
    assert.ok(!after.includes('copy') && after.includes('Keep me'), after)
    assert.equal(entriesLeft(board, /copy/g), 2, 'the archive does not hold both tasks')
    const undone = await board.call('POST', '/api/undo', { token: pressed.json().undoToken })
    assert.equal(undone.status, 200, undone.body)
    assert.equal(readFileSync(board.path, 'utf8'), before)
    assert.equal(entriesLeft(board, /copy/g), 0)
  } finally { await board.close() }
})

test('one press writes the progress file once and the archive once (#2499)', { timeout: 40_000 }, async () => {
  const board = await startBoard(`# Progress\n\n## alpha\n${ended('a1110001', 'Row one')}\n${ended('a1110002', 'Row two')}\n${manual('Row three', ['x'])}`, { faults: true })
  try {
    const rows = keyed([...await board.rowsOf('Row one'), ...await board.rowsOf('Row two'), ...await board.rowsOf('Row three')])
    assert.equal(rows.length, 3)
    const pressed = await board.call('POST', '/api/archive-shown', { rows })
    assert.equal(pressed.status, 200, pressed.body)
    assert.equal(pressed.json().canUndo, true)
    assert.equal(board.renamesOf('progress.md'), 1, 'the progress file was replaced more than once')
    assert.equal(board.renamesOf(ARCHIVE), 1, 'the archive file was replaced more than once')
  } finally { await board.close() }
})

test('a read-back failure after the progress rename reports the rows moved and keeps Undo (#2499)', { timeout: 40_000 }, async () => {
  const board = await startBoard(`# Progress\n\n## alpha\n${ended('a1110001', 'Row one')}\n${ended('a1110002', 'Row two')}\n## beta\n${ended('b2220001', 'Row three')}\n`, { faults: true })
  try {
    const before = readFileSync(board.path, 'utf8')
    const rows = keyed([...await board.rowsOf('Row one'), ...await board.rowsOf('Row two')])
    board.failReadBack('progress.md')
    const pressed = await board.call('POST', '/api/archive-shown', { rows })
    const after = readFileSync(board.path, 'utf8')
    assert.ok(!after.includes('Row one') && !after.includes('Row two') && after.includes('Row three'), `the rows did not move: ${after}`)
    assert.equal(pressed.status, 200, pressed.body)
    assert.doesNotMatch(pressed.json().note, /not archived|沒有封存/, pressed.json().note)
    assert.equal(pressed.json().canUndo, true, pressed.body)
    const undone = await board.call('POST', '/api/undo', { token: pressed.json().undoToken })
    assert.equal(undone.status, 200, undone.body)
    assert.equal(readFileSync(board.path, 'utf8'), before)
    assert.equal(entriesLeft(board, /Row (one|two)/g), 0)
  } finally { await board.close() }
})

test('Undo retried after an archive read-back failure leaves no duplicate entry (#2499)', { timeout: 40_000 }, async () => {
  const board = await startBoard(`# Progress\n\n## alpha\n${ended('a1110001', 'Row one')}\n${ended('a1110002', 'Row two')}\n${manual('Row three', ['x'])}`, { faults: true })
  try {
    const before = readFileSync(board.path, 'utf8')
    const rows = keyed([...await board.rowsOf('Row one'), ...await board.rowsOf('Row two'), ...await board.rowsOf('Row three')])
    const pressed = await board.call('POST', '/api/archive-shown', { rows })
    assert.equal(pressed.status, 200, pressed.body)
    board.failReadBack(ARCHIVE)
    let undone = await board.call('POST', '/api/undo', { token: pressed.json().undoToken })
    for (let tries = 0; undone.status !== 200 && tries < 3; tries += 1) {
      assert.equal(undone.json().retryUndo, true, undone.body)
      undone = await board.call('POST', '/api/undo', { token: pressed.json().undoToken })
    }
    assert.equal(undone.status, 200, undone.body)
    assert.equal(readFileSync(board.path, 'utf8'), before)
    assert.equal(entriesLeft(board, /Row (one|two|three)/g), 0, 'an entry stayed in the archive')
  } finally { await board.close() }
})

test('Undo restores both files byte for byte when the press emptied a project section (#2499)', { timeout: 40_000 }, async () => {
  const board = await startBoard(`# Progress\n\n## alpha\n${manual('Stays', [' '])}\n## beta\n${manual('Hand done', ['x', 'x'])}\n${ended('b2220001', 'Block done')}\n## gamma\n${manual('Gamma open', [' '])}`)
  try {
    const before = readFileSync(board.path, 'utf8')
    const rows = keyed([...await board.rowsOf('Hand done'), ...await board.rowsOf('Block done')])
    assert.equal(rows.length, 2)
    const pressed = await board.call('POST', '/api/archive-shown', { rows })
    assert.equal(pressed.status, 200, pressed.body)
    const after = readFileSync(board.path, 'utf8')
    assert.ok(!after.includes('## beta'), `the emptied section stayed: ${after}`)
    const undone = await board.call('POST', '/api/undo', { token: pressed.json().undoToken })
    assert.equal(undone.status, 200, undone.body)
    assert.equal(readFileSync(board.path, 'utf8'), before)
    assert.equal(entriesLeft(board, /Hand done|Block done/g), 0)
    assert.equal((existsSync(join(board.dir, ARCHIVE)) ? readFileSync(join(board.dir, ARCHIVE), 'utf8') : '').trim(), '')
  } finally { await board.close() }
})

test('Undo after another write in between restores every row or refuses whole (#2499)', { timeout: 60_000 }, async () => {
  const initial = `# Progress\n\n## alpha\n${manual('Row one', ['x'])}\n${manual('Row two', ['x'])}\n${ended('a1110001', 'Row three')}\n`
  // An unrelated write meanwhile: every row comes back and the write stays.
  const kept = await startBoard(initial)
  try {
    const rows = keyed([...await kept.rowsOf('Row one'), ...await kept.rowsOf('Row two'), ...await kept.rowsOf('Row three')])
    const pressed = await kept.call('POST', '/api/archive-shown', { rows })
    assert.equal(pressed.status, 200, pressed.body)
    const added = '\n## omega\n### Added meanwhile\n- [ ] open\n'
    writeFileSync(kept.path, readFileSync(kept.path, 'utf8') + added)
    const undone = await kept.call('POST', '/api/undo', { token: pressed.json().undoToken })
    assert.equal(undone.status, 200, undone.body)
    const text = readFileSync(kept.path, 'utf8')
    for (const title of ['Row one', 'Row two', 'Row three', 'Added meanwhile']) assert.ok(text.includes(title), `${title} missing: ${text}`)
    assert.equal(entriesLeft(kept, /Row (one|two|three)/g), 0)
  } finally { await kept.close() }
  // A write that makes one row's place ambiguous: Undo refuses whole and changes neither file.
  const refused = await startBoard(initial)
  try {
    const rows = keyed([...await refused.rowsOf('Row one'), ...await refused.rowsOf('Row two'), ...await refused.rowsOf('Row three')])
    const pressed = await refused.call('POST', '/api/archive-shown', { rows })
    assert.equal(pressed.status, 200, pressed.body)
    writeFileSync(refused.path, readFileSync(refused.path, 'utf8') + '\n## alpha\n### Row two\n- [ ] a new task with the same title\n')
    const progress = readFileSync(refused.path, 'utf8'), archive = readFileSync(join(refused.dir, ARCHIVE), 'utf8')
    const result = await refused.call('POST', '/api/undo', { token: pressed.json().undoToken })
    assert.equal(result.status, 409, result.body)
    assert.equal(readFileSync(refused.path, 'utf8'), progress, 'a refused Undo changed the progress file')
    assert.equal(readFileSync(join(refused.dir, ARCHIVE), 'utf8'), archive, 'a refused Undo changed the archive file')
  } finally { await refused.close() }
})

// Review of #2512, round 3 (Codex on 81f0d5f7).
const finishedOf = async (board, title) => (await board.call('GET', '/api/board?shelves=all')).json().model.finished.filter(row => row.title === title)

test('review of #2512: two finished hand-kept tasks with several blank lines between them leave, and the open task after them stays (#2499)', async () => {
  const { takeTasks } = await import('../hooks/blocks.ts')
  const text = '# Progress\n\n## alpha\n### A\n- [x] a\n\n\n\n### B\n- [x] b\n\n### C\n- [ ] still open\n'
  const lines = text.split('\n')
  const ref = title => ({ project: 'alpha', title, line: lines.indexOf(`### ${title}`), session: null })
  const out = takeTasks(text, [ref('A'), ref('B')], NOW)
  assert.deepEqual(out.taken.map(one => one.title), ['A', 'B'])
  assert.ok(out.text.includes('### C\n- [ ] still open'), JSON.stringify(out.text))
  assert.ok(!/### A|### B/.test(out.text), JSON.stringify(out.text))
})

test('review of #2512: a hand-kept row is taken only while it is finished: an open namesake that moved onto its line stays (#2499)', async () => {
  const { takeTasks } = await import('../hooks/blocks.ts')
  // The page saw the finished `Same` at this line; another writer then removed the row above, so the open `Same` moved up onto it.
  const text = '# Progress\n\n## alpha\n### Same\n- [ ] still open\n\n### Same\n- [x] finished\n'
  const ref = { project: 'alpha', title: 'Same', line: text.split('\n').indexOf('### Same'), session: null }
  const out = takeTasks(text, [ref], NOW)
  assert.deepEqual([out.taken.length, out.missed.length], [0, 1])
  assert.equal(out.text, text)
})

test('review of #2512: a finished row archives though an unselected namesake in its project waits on a question (#2499)', { timeout: 40_000 }, async () => {
  const board = await startBoard('# Progress\n\n## alpha\n### Same\n- [x] the done copy\n\n### Same\n- [?] Which colour?\n')
  try {
    const rows = await finishedOf(board, 'Same')
    assert.equal(rows.length, 1)
    const pressed = await board.call('POST', '/api/archive-shown', { rows: keyed(rows) })
    assert.equal(pressed.status, 200, pressed.body)
    assert.doesNotMatch(pressed.json().note, /not archived|沒有封存/, pressed.json().note)
    const after = readFileSync(board.path, 'utf8')
    assert.ok(!after.includes('the done copy') && after.includes('Which colour?'), after)
    assert.equal(entriesLeft(board, /the done copy/g), 1)
  } finally { await board.close() }
})

// Review of #2512, round 5: one press is one transaction. A row is the exact text the page drew; entries an earlier try of
// the press appended for rows it no longer takes come back out; once the progress file is replaced the press takes nothing
// more; and Undo puts back exactly the pass that was written.
const TWO_ROWS = '# Progress\n\n## alpha\n### A\n- [x] row a\n\n### B\n- [x] row b\n\n### C\n- [ ] still open\n'
const finishedRows = async (board, ...titles) => keyed((await Promise.all(titles.map(title => finishedOf(board, title)))).flat())
const stayedNote = (note, title) => assert.ok(note.includes(`“${title}” was not archived`), note)

test('a row edited between the archive append and the progress replace stays, and its first entry is taken back out (#2499)', { timeout: 40_000 }, async () => {
  const board = await startBoard(TWO_ROWS, { faults: true })
  try {
    const rows = await finishedRows(board, 'A', 'B')
    assert.equal(rows.length, 2)
    // Right after the archive is written, another writer edits A before the board replaces the progress file.
    const edited = TWO_ROWS.replace('- [x] row a', '- [x] row a, edited')
    board.writeAfter(ARCHIVE, edited, board.path)
    const pressed = await board.call('POST', '/api/archive-shown', { rows })
    assert.equal(pressed.status, 200, pressed.body)
    stayedNote(pressed.json().note, 'A')
    const progress = readFileSync(board.path, 'utf8')
    assert.ok(progress.includes('- [x] row a, edited') && !progress.includes('row b'), progress)
    assert.equal(entriesLeft(board, /row a/g), 0, 'the archive keeps an entry of the row that stayed')
    assert.equal(entriesLeft(board, /row b/g), 1)
  } finally { await board.close() }
})

test('Undo after a retry that dropped an edited row leaves no entry for a row still on the board (#2499)', { timeout: 40_000 }, async () => {
  const board = await startBoard(TWO_ROWS, { faults: true })
  try {
    const rows = await finishedRows(board, 'A', 'B')
    const edited = TWO_ROWS.replace('- [x] row a', '- [x] row a, edited')
    board.writeAfter(ARCHIVE, edited, board.path)
    const pressed = await board.call('POST', '/api/archive-shown', { rows })
    assert.equal(pressed.status, 200, pressed.body)
    assert.equal(pressed.json().canUndo, true, pressed.body)
    const undone = await board.call('POST', '/api/undo', { token: pressed.json().undoToken })
    assert.equal(undone.status, 200, undone.body)
    assert.equal(readFileSync(board.path, 'utf8'), edited)
    assert.equal(entriesLeft(board, /row a|row b/g), 0, 'an entry stayed in the archive for a row that is on the board')
  } finally { await board.close() }
})

test('a single Archive whose task was edited before the replace archives nothing and leaves no entry (#2499)', { timeout: 40_000 }, async () => {
  const initial = '# Progress\n\n## alpha\n### Solo\n- [x] row solo\n\n### C\n- [ ] still open\n'
  const board = await startBoard(initial, { faults: true })
  try {
    const [row] = await finishedRows(board, 'Solo')
    const edited = initial.replace('- [x] row solo', '- [x] row solo, edited')
    board.writeAfter(ARCHIVE, edited, board.path)
    const pressed = await board.call('POST', '/api/act', { key: row.key, type: 'archive', text: '', session: '', fp: row.fp })
    assert.equal(pressed.status, 409, pressed.body)
    assert.equal(pressed.json().canUndo, undefined, pressed.body)
    assert.equal(readFileSync(board.path, 'utf8'), edited)
    assert.equal(entriesLeft(board, /row solo/g), 0, 'the archive keeps an entry of a task that stayed')
  } finally { await board.close() }
})

test('a row another writer removed before the replace is not kept as an archive entry by this press (#2499)', { timeout: 40_000 }, async () => {
  const board = await startBoard(TWO_ROWS, { faults: true })
  try {
    const rows = await finishedRows(board, 'A', 'B')
    const withoutA = TWO_ROWS.replace('### A\n- [x] row a\n\n', '')
    board.writeAfter(ARCHIVE, withoutA, board.path)
    const pressed = await board.call('POST', '/api/archive-shown', { rows })
    assert.equal(pressed.status, 200, pressed.body)
    stayedNote(pressed.json().note, 'A')
    assert.ok(!readFileSync(board.path, 'utf8').includes('row b'), readFileSync(board.path, 'utf8'))
    assert.equal(entriesLeft(board, /row a/g), 0, 'the press kept an entry of a row another writer removed')
    assert.equal(entriesLeft(board, /row b/g), 1)
    const undone = await board.call('POST', '/api/undo', { token: pressed.json().undoToken })
    assert.equal(undone.status, 200, undone.body)
    assert.equal(readFileSync(board.path, 'utf8'), withoutA)
    assert.equal(entriesLeft(board, /row a|row b/g), 0)
  } finally { await board.close() }
})

test('a retry after an unrelated edit appends no second entry (#2499)', { timeout: 40_000 }, async () => {
  const board = await startBoard(TWO_ROWS, { faults: true })
  try {
    const rows = await finishedRows(board, 'A', 'B')
    // A section added above the rows moves every line down; the rows themselves read as the page drew them.
    const moved = TWO_ROWS.replace('## alpha\n', '## omega\n### Unrelated\n- [ ] open\n\n## alpha\n')
    board.writeAfter(ARCHIVE, moved, board.path)
    const pressed = await board.call('POST', '/api/archive-shown', { rows })
    assert.equal(pressed.status, 200, pressed.body)
    assert.doesNotMatch(pressed.json().note, /not archived/, pressed.json().note)
    const progress = readFileSync(board.path, 'utf8')
    assert.ok(progress.includes('Unrelated') && !/row a|row b/.test(progress), progress)
    assert.equal(entriesLeft(board, /row a/g), 1)
    assert.equal(entriesLeft(board, /row b/g), 1)
    assert.equal(board.renamesOf(ARCHIVE), 1, 'the archive was written again')
    const undone = await board.call('POST', '/api/undo', { token: pressed.json().undoToken })
    assert.equal(undone.status, 200, undone.body)
    assert.equal(readFileSync(board.path, 'utf8'), moved)
    assert.equal(entriesLeft(board, /row a|row b/g), 0)
  } finally { await board.close() }
})

test('after the progress file is replaced the press takes nothing more, and Undo refuses whole when a row was put back (#2499)', { timeout: 40_000 }, async () => {
  const board = await startBoard(TWO_ROWS, { faults: true })
  try {
    const rows = await finishedRows(board, 'A', 'B')
    // Right after the board's replace, another writer's file puts A back (B stays out).
    const putBack = TWO_ROWS.replace('### B\n- [x] row b\n\n', '')
    board.writeAfter('progress.md', putBack)
    const pressed = await board.call('POST', '/api/archive-shown', { rows })
    assert.equal(pressed.status, 200, pressed.body)
    assert.equal(readFileSync(board.path, 'utf8'), putBack, 'the press took a row out after its replace')
    assert.equal(board.renamesOf('progress.md'), 1, 'the progress file was replaced more than once')
    const progress = readFileSync(board.path, 'utf8'), archive = readFileSync(join(board.dir, ARCHIVE), 'utf8')
    assert.equal(entriesLeft(board, /row a/g), 1)
    assert.equal(entriesLeft(board, /row b/g), 1)
    const undone = await board.call('POST', '/api/undo', { token: pressed.json().undoToken })
    assert.equal(undone.status, 409, undone.body)
    assert.equal(readFileSync(board.path, 'utf8'), progress, 'a refused Undo changed the progress file')
    assert.equal(readFileSync(join(board.dir, ARCHIVE), 'utf8'), archive, 'a refused Undo changed the archive file')
  } finally { await board.close() }
})

test('a finished row whose heading follows a comment\'s closing mark on the same line stays, and the comment still closes (#2499)', { timeout: 40_000 }, async () => {
  const initial = '# Progress\n\n## alpha\n<!-- an old note\n- [ ] ignored -->### Done\n- [x] completed\n\n## beta\n### Open\n- [ ] still open\n'
  const board = await startBoard(initial)
  try {
    const rows = await finishedRows(board, 'Done')
    assert.equal(rows.length, 1)
    const pressed = await board.call('POST', '/api/archive-shown', { rows })
    assert.equal(pressed.status, 409, pressed.body)
    stayedNote(pressed.json().note, 'Done')
    // Taking the heading's line alone would leave the comment open over every line after it.
    assert.equal(readFileSync(board.path, 'utf8'), initial)
    assert.equal(entriesLeft(board, /completed/g), 0)
    assert.equal((await board.rowsOf('Open')).length, 1)
  } finally { await board.close() }
})

test('a single Archive of a finished row whose heading closes a comment at the end of the file stays, and the comment still closes (#2499)', { timeout: 40_000 }, async () => {
  const initial = '# Progress\n\n## alpha\n<!-- note\nhidden words\n-->### B\n- [x] row b\n'
  const board = await startBoard(initial)
  try {
    const [row] = await finishedRows(board, 'B')
    assert.notEqual(row, undefined)
    const pressed = await board.call('POST', '/api/act', { key: row.key, type: 'archive', text: '', session: '', fp: row.fp })
    assert.equal(pressed.status, 409, pressed.body)
    // No line follows the task, but taking it would still leave the file ending inside the comment, over whatever is written next.
    assert.equal(readFileSync(board.path, 'utf8'), initial)
    assert.equal(entriesLeft(board, /row b/g), 0)
  } finally { await board.close() }
})

test('a finished row whose heading closes a comment stays when a code fence follows it to the end of the file, by a single or a bulk press (#2499)', { timeout: 40_000 }, async () => {
  const initial = '# Progress\n\n## alpha\n<!-- note\nhidden words\n-->### B\n- [x] row b\n```\ncode\n'
  const board = await startBoard(initial)
  try {
    const rows = await finishedRows(board, 'B')
    assert.equal(rows.length, 1)
    // Taken, the file would end inside the comment instead of the fence: a fence closed later would no longer show what follows.
    const single = await board.call('POST', '/api/act', { key: rows[0].key, type: 'archive', text: '', session: '', fp: rows[0].fp })
    assert.equal(single.status, 409, single.body)
    const bulk = await board.call('POST', '/api/archive-shown', { rows })
    assert.equal(bulk.status, 409, bulk.body)
    stayedNote(bulk.json().note, 'B')
    assert.equal(readFileSync(board.path, 'utf8'), initial)
    assert.equal(entriesLeft(board, /row b/g), 0)
  } finally { await board.close() }
})

test('two finished rows that share a comment both stay when archived together, and the file keeps every line (#2499)', { timeout: 40_000 }, async () => {
  const initial = '# Progress\n\n## alpha\n### A\n- [x] row a\n<!-- note\nhidden words\n-->### B\n- [x] row b\n\n### Keep\n- [ ] keep\n'
  const board = await startBoard(initial)
  try {
    const rows = await finishedRows(board, 'A', 'B')
    assert.equal(rows.length, 2)
    const pressed = await board.call('POST', '/api/archive-shown', { rows })
    assert.equal(pressed.status, 409, pressed.body)
    stayedNote(pressed.json().note, 'A')
    stayedNote(pressed.json().note, 'B')
    assert.equal(readFileSync(board.path, 'utf8'), initial)
    assert.equal(entriesLeft(board, /row a|row b|keep/g), 0)
    assert.equal((await board.rowsOf('Keep')).length, 1)
  } finally { await board.close() }
})

test('a different finished task that moved onto the selected line is not archived in its place (#2499)', { timeout: 40_000 }, async () => {
  const initial = '# Progress\n\n## alpha\n### Same\n- [x] first copy\n\n### Same\n- [x] second copy\n\n### C\n- [ ] still open\n'
  const board = await startBoard(initial, { faults: true })
  try {
    const all = await finishedOf(board, 'Same')
    assert.equal(all.length, 2)
    // The person archives the first copy only. Another writer then removes it, and the second copy moves onto its line.
    // The second of two namesakes carries `#2` in its key; the first copy is the other one.
    const first = all.find(row => !/#\d+$/.test(row.key))
    assert.ok(first, JSON.stringify(all))
    const moved = initial.replace('### Same\n- [x] first copy\n\n', '')
    board.writeAfter(ARCHIVE, moved, board.path)
    const pressed = await board.call('POST', '/api/archive-shown', { rows: keyed([first]) })
    assert.equal(readFileSync(board.path, 'utf8'), moved, 'the task that moved onto the line was archived')
    assert.equal(entriesLeft(board, /second copy/g), 0)
    assert.equal(entriesLeft(board, /first copy/g), 0)
    assert.equal(pressed.status, 409, pressed.body)
    stayedNote(pressed.json().note, 'Same')
  } finally { await board.close() }
})

// Owner's call on #2512 (Fable design): a task leaves only as a whole piece of the file. The lines left must read as before,
// and the task's own lines must read alone as they read in place, whichever comment or fence edge it crosses.
test('a finished task that crosses two comment edges stays, by a single or a bulk press, and the archive gets no comment mark (#2499)', { timeout: 40_000 }, async () => {
  const initial = '# Progress\n\n## alpha\n### A\n- [x] row a\n## beta\n<!-- old\n-->### B\n- [x] row b\n<!-- new\n'
  const board = await startBoard(initial)
  try {
    const rows = await finishedRows(board, 'B', 'A')
    assert.equal(rows.length, 2)
    const single = await board.call('POST', '/api/act', { key: rows[0].key, type: 'archive', text: '', session: '', fp: rows[0].fp })
    assert.equal(single.status, 409, single.body)
    assert.equal(readFileSync(board.path, 'utf8'), initial)
    const bulk = await board.call('POST', '/api/archive-shown', { rows })
    assert.equal(bulk.status, 200, bulk.body)
    stayedNote(bulk.json().note, 'B')
    const progress = readFileSync(board.path, 'utf8')
    assert.ok(progress.includes('<!-- old\n-->### B\n- [x] row b\n<!-- new\n') && !progress.includes('row a'), progress)
    assert.equal(entriesLeft(board, /row a/g), 1)
    assert.equal(entriesLeft(board, /row b|<!--|-->/g), 0, 'the archive took a line of the comment')
  } finally { await board.close() }
})

test('a single Archive leaves the section heading that closes a comment, so the tasks after it still show (#2500)', { timeout: 40_000 }, async () => {
  const initial = '# Progress\n\n<!-- note\n-->## alpha\n### B\n- [x] row b\n## Keep\n### C\n- [ ] stay\n'
  const board = await startBoard(initial)
  try {
    const [row] = await finishedRows(board, 'B')
    const pressed = await board.call('POST', '/api/act', { key: row.key, type: 'archive', text: '', session: '', fp: row.fp })
    assert.equal(pressed.status, 200, pressed.body)
    const progress = readFileSync(board.path, 'utf8')
    assert.ok(progress.includes('<!-- note\n-->## alpha\n') && !progress.includes('row b'), progress)
    assert.equal(entriesLeft(board, /row b/g), 1)
    assert.equal((await board.rowsOf('C')).length, 1, 'the open task after the section went inside the comment')
  } finally { await board.close() }
})

test('a bulk Archive that empties a section whose heading closes a comment keeps that heading (#2500)', { timeout: 40_000 }, async () => {
  const initial = '# Progress\n\n<!-- note\n-->## alpha\n### B\n- [x] row b\n### D\n- [x] row d\n## Keep\n### C\n- [ ] stay\n'
  const board = await startBoard(initial)
  try {
    const rows = await finishedRows(board, 'B', 'D')
    assert.equal(rows.length, 2)
    const pressed = await board.call('POST', '/api/archive-shown', { rows })
    assert.equal(pressed.status, 200, pressed.body)
    const progress = readFileSync(board.path, 'utf8')
    assert.ok(progress.includes('<!-- note\n-->## alpha\n') && !/row b|row d/.test(progress), progress)
    assert.equal(entriesLeft(board, /row b|row d/g), 2)
    assert.equal((await board.rowsOf('C')).length, 1, 'the open task after the section went inside the comment')
  } finally { await board.close() }
})

test('two finished tasks that may each leave alone are read together in one press, so the task after them still shows (#2499)', { timeout: 40_000 }, async () => {
  // B's heading closes the comment that `<!-- old` opened; C's heading closes a comment of its own. Either may go alone,
  // but with both gone `<!-- old` would run on over D.
  const initial = '# Progress\n\n## alpha\n<!-- old\n<!-- a -->### B\n- [x] row b\n<!-- x -->### C\n- [x] row c\n### D\n- [ ] d\n'
  const board = await startBoard(initial)
  try {
    const rows = await finishedRows(board, 'B', 'C')
    assert.equal(rows.length, 2)
    const pressed = await board.call('POST', '/api/archive-shown', { rows })
    assert.equal(pressed.status, 200, pressed.body)
    stayedNote(pressed.json().note, 'C')
    const progress = readFileSync(board.path, 'utf8')
    assert.ok(!progress.includes('row b') && progress.includes('<!-- x -->### C\n- [x] row c\n'), progress)
    assert.equal(entriesLeft(board, /row b/g), 1)
    assert.equal(entriesLeft(board, /row c/g), 0)
    assert.equal((await board.rowsOf('D')).length, 1, 'the open task after them went inside the comment')
  } finally { await board.close() }
})

test('Undo after another write puts a task back under the section heading the press kept, with no second heading (#2499)', { timeout: 60_000 }, async () => {
  const added = '\n## omega\n### Added meanwhile\n- [ ] open\n'
  const headings = text => text.match(/^(?:-->)?## alpha$/gm)?.length ?? 0
  // A single Archive of the only task under a heading that closes a comment, then an unrelated write, then Undo.
  const single = await startBoard('# Progress\n\n<!-- note\n-->## alpha\n### B\n- [x] row b\n## Keep\n### C\n- [ ] stay\n')
  try {
    const [row] = await finishedRows(single, 'B')
    const pressed = await single.call('POST', '/api/act', { key: row.key, type: 'archive', text: '', session: '', fp: row.fp })
    assert.equal(pressed.status, 200, pressed.body)
    writeFileSync(single.path, readFileSync(single.path, 'utf8') + added)
    const undone = await single.call('POST', '/api/undo', { token: pressed.json().undoToken })
    assert.equal(undone.status, 200, undone.body)
    const text = readFileSync(single.path, 'utf8')
    assert.equal(headings(text), 1, text)
    assert.ok(text.includes('<!-- note\n-->## alpha\n### B\n- [x] row b\n') && text.includes('Added meanwhile'), text)
    assert.equal(entriesLeft(single, /row b/g), 0)
  } finally { await single.close() }
  // The same with a bulk press that empties the section.
  const bulk = await startBoard('# Progress\n\n<!-- note\n-->## alpha\n### B\n- [x] row b\n### D\n- [x] row d\n## Keep\n### C\n- [ ] stay\n')
  try {
    const pressed = await bulk.call('POST', '/api/archive-shown', { rows: await finishedRows(bulk, 'B', 'D') })
    assert.equal(pressed.status, 200, pressed.body)
    writeFileSync(bulk.path, readFileSync(bulk.path, 'utf8') + added)
    const undone = await bulk.call('POST', '/api/undo', { token: pressed.json().undoToken })
    assert.equal(undone.status, 200, undone.body)
    const text = readFileSync(bulk.path, 'utf8')
    assert.equal(headings(text), 1, text)
    assert.ok(text.includes('<!-- note\n-->## alpha\n### B\n- [x] row b\n') && text.includes('### D\n- [x] row d\n') && text.includes('Added meanwhile'), text)
    assert.equal(entriesLeft(bulk, /row b|row d/g), 0)
  } finally { await bulk.close() }
})

// Review of #2512 on 97c289e1, owner's call: where the Undo record cannot place a task (a hand-kept task an earlier step's
// cleanup moved, or an emptied heading next to a comment beside a twin section), Undo after another write refuses and changes
// neither file; Undo right after the press still gives the file back. Other twin sections keep it (tests/undo.test.mjs).
const shared = async (initial, press) => {
  const now = await startBoard(initial)
  try {
    const pressed = await press(now)
    assert.equal(pressed.status, 200, pressed.body)
    const undone = await now.call('POST', '/api/undo', { token: pressed.json().undoToken })
    assert.equal(undone.status, 200, undone.body)
    assert.equal(readFileSync(now.path, 'utf8'), initial)
  } finally { await now.close() }
  const later = await startBoard(initial)
  try {
    const pressed = await press(later)
    assert.equal(pressed.status, 200, pressed.body)
    writeFileSync(later.path, readFileSync(later.path, 'utf8') + '\n## omega\n### Added meanwhile\n- [ ] open\n')
    const progress = readFileSync(later.path, 'utf8'), archive = readFileSync(join(later.dir, ARCHIVE), 'utf8')
    const result = await later.call('POST', '/api/undo', { token: pressed.json().undoToken })
    assert.equal(result.status, 409, result.body)
    assert.equal(readFileSync(later.path, 'utf8'), progress, 'a refused Undo changed the progress file')
    assert.equal(readFileSync(join(later.dir, ARCHIVE), 'utf8'), archive, 'a refused Undo changed the archive file')
  } finally { await later.close() }
}

test('a bulk Undo after another write refuses when an empty section above moved a hand-kept task, and Undo right after the press gives the file back (#2499)', { timeout: 60_000 }, async () => {
  await shared('# Progress\n\n## alpha\n## alpha\n### A\n- [x] a\n### B\n- [x] b\n## alpha\n### C\n- [ ] stay\n',
    async board => board.call('POST', '/api/archive-shown', { rows: await finishedRows(board, 'A', 'B') }))
})

test('a single Undo after another write refuses when the emptied heading closes a comment beside a twin section, and Undo right after the press gives the file back (#2499)', { timeout: 60_000 }, async () => {
  await shared('# Progress\n\n<!-- note\n-->## alpha\n### B\n- [x] row b\n## alpha\n## Keep\n### C\n- [ ] stay\n', async board => {
    const [row] = await finishedRows(board, 'B')
    const pressed = await board.call('POST', '/api/act', { key: row.key, type: 'archive', text: '', session: '', fp: row.fp })
    // The press keeps the heading that closes the comment (#2500): that is what leaves the record unsure which heading went.
    assert.match(readFileSync(board.path, 'utf8'), /^-->## alpha$/m)
    return pressed
  })
})

// Review of #2512 on 1f27b3e4 and its R6 Fable diagnosis: an Archive record is tried at the press, on the file the press left,
// the way Undo works after another write. A record that does not give back the file the press read refuses after another
// write; one that does restores as main does. The owner's call on #2512 (fail closed): with two or more sections of the
// project's name, Undo after another write refuses whatever the layout.
test('a bulk Undo after another write refuses when cleanup moved an open namesake onto a finished task\'s lines, and Undo right after the press gives the file back (#2499)', { timeout: 60_000 }, async () => {
  await shared('# Progress\n\n## alpha\n\n\n## beta\n### A\n- [x] a\n## alpha\n### A\n- [x] a\n- [ ] open\n### B\n- [x] b\n',
    async board => board.call('POST', '/api/archive-shown', { rows: await finishedRows(board, 'A', 'B') }))
})

test('a single Undo after another write refuses when a kept empty heading above would put the restored section in the wrong place, and Undo right after the press gives the file back (#2499)', { timeout: 60_000 }, async () => {
  await shared('# Progress\n\n<!-- note\n-->## alpha\n## alpha\n### Keeper\n- [ ] k\n## alpha\n### B\n- [x] b\n## alpha\n### Last\n- [ ] k2\n', async board => {
    const [row] = await finishedRows(board, 'B')
    return board.call('POST', '/api/act', { key: row.key, type: 'archive', text: '', session: '', fp: row.fp })
  })
})

test('a single Undo after another write refuses beside a twin section, with an ordinary done stamp too, and Undo right after the press gives the file back (owner call on #2512)', { timeout: 60_000 }, async () => {
  await shared('# Progress\n\n## alpha\n### A\n- [x] a <!-- done 2026-10-20 -->\n## alpha\n### Open\n- [ ] stay\n## beta\n### Beta task\n- [ ] Open\n', async board => {
    const [row] = await finishedRows(board, 'A')
    return board.call('POST', '/api/act', { key: row.key, type: 'archive', text: '', session: '', fp: row.fp })
  })
})

test('a bulk Undo after another write refuses for tasks under twin sections, with ordinary done stamps too, and Undo right after the press gives the file back (owner call on #2512)', { timeout: 60_000 }, async () => {
  await shared('# Progress\n\n## alpha\n### A\n- [x] a <!-- done 2026-10-20 -->\n## alpha\n### B\n- [x] b <!-- done 2026-10-19 -->\n### Open\n- [ ] stay\n',
    async board => board.call('POST', '/api/archive-shown', { rows: await finishedRows(board, 'A', 'B') }))
})

test('a single Undo after another write refuses when a twin section holds a task that differs only inside a code fence, and Undo right after the press gives the file back (#2499)', { timeout: 60_000 }, async () => {
  await shared('# Progress\n\n<!-- note\n-->## alpha\n## alpha\n### A\n- [x] a\n~~~\nfirst\n\nsecond\n~~~\n## alpha\n### A\n- [x] a\n~~~\nfirst\nsecond\n~~~\n## alpha\n### Last\n- [ ] k\n', async board => {
    const rows = await finishedRows(board, 'A')
    const pressed = await board.call('POST', '/api/act', { key: rows[1].key, type: 'archive', text: '', session: '', fp: rows[1].fp })
    // The press took the second A, the one with no blank line in its fence.
    assert.match(readFileSync(board.path, 'utf8'), /first\n\nsecond/)
    assert.doesNotMatch(readFileSync(board.path, 'utf8'), /first\nsecond/)
    return pressed
  })
})

test('a single Undo refuses when another write moved the twin section beside a comment-closing heading the press emptied (#2499)', { timeout: 60_000 }, async () => {
  const board = await startBoard('# Progress\n\n## beta\n### Beta task\n- [ ] open\n<!-- note\n-->## alpha\n### B\n- [x] b\n## alpha\n### Keeper\n- [ ] k\n')
  try {
    const [row] = await finishedRows(board, 'B')
    const pressed = await board.call('POST', '/api/act', { key: row.key, type: 'archive', text: '', session: '', fp: row.fp })
    assert.equal(pressed.status, 200, pressed.body)
    const left = readFileSync(board.path, 'utf8'), keeper = '## alpha\n### Keeper\n- [ ] k\n'
    assert.ok(left.endsWith(keeper), left)
    writeFileSync(board.path, ('# Progress\n\n' + keeper + left.slice('# Progress\n\n'.length)).slice(0, -keeper.length))
    const progress = readFileSync(board.path, 'utf8'), archive = readFileSync(join(board.dir, ARCHIVE), 'utf8')
    const result = await board.call('POST', '/api/undo', { token: pressed.json().undoToken })
    assert.equal(result.status, 409, result.body)
    assert.equal(readFileSync(board.path, 'utf8'), progress, 'a refused Undo changed the progress file')
    assert.equal(readFileSync(join(board.dir, ARCHIVE), 'utf8'), archive, 'a refused Undo changed the archive file')
  } finally { await board.close() }
})

test('a single Undo after another write puts a task back under a heading written with closing hashes, as main does (#2499)', { timeout: 60_000 }, async () => {
  const board = await startBoard('# Progress\n\n## alpha ##\n### B\n- [x] b\n## beta\n### Beta task\n- [ ] Open\n')
  try {
    const [row] = await finishedRows(board, 'B')
    const pressed = await board.call('POST', '/api/act', { key: row.key, type: 'archive', text: '', session: '', fp: row.fp })
    assert.equal(pressed.status, 200, pressed.body)
    writeFileSync(board.path, readFileSync(board.path, 'utf8').replace('- [ ] Open', '- [ ] Beta edited'))
    const undone = await board.call('POST', '/api/undo', { token: pressed.json().undoToken })
    assert.equal(undone.status, 200, undone.body)
    const text = readFileSync(board.path, 'utf8'), at = needle => text.indexOf(needle)
    assert.match(text, /^## alpha( ##)?$/m)
    assert.ok(at('## alpha') >= 0 && at('## alpha') < at('### B\n- [x] b\n') && at('### B\n') < at('## beta') && text.includes('- [ ] Beta edited'), text)
    assert.equal(entriesLeft(board, /- \[x\] b/g), 0)
  } finally { await board.close() }
})

test('#2552: a second press whose rows are already gone archives nothing and leaves the first press\'s Undo working', { timeout: 40_000 }, async () => {
  const board = await startBoard(`# Progress\n\n## alpha\n${ended('a1110001', 'Alpha one')}\n${ended('a1110002', 'Alpha two')}\n`)
  try {
    const before = readFileSync(board.path, 'utf8')
    const rows = await twoRows(board, ['Alpha one', 'Alpha two'])
    const first = await board.call('POST', '/api/archive-shown', { rows })
    assert.equal(first.status, 200, first.body)
    // The same press again, before the page has the first answer: its rows are gone.
    const second = await board.call('POST', '/api/archive-shown', { rows })
    assert.equal(second.status, 409, second.body)
    assert.equal(second.json().undoToken, undefined, second.body)
    const undone = await board.call('POST', '/api/undo', { token: first.json().undoToken })
    assert.equal(undone.status, 200, undone.body)
    assert.equal(readFileSync(board.path, 'utf8'), before)
  } finally { await board.close() }
})

test('#2552: a second single Archive of a task that is already gone leaves the first press\'s Undo working', { timeout: 40_000 }, async () => {
  const initial = '# Progress\n\n## alpha\n### Solo\n- [x] row solo\n\n### C\n- [ ] still open\n'
  const board = await startBoard(initial)
  try {
    const [row] = await finishedRows(board, 'Solo')
    const press = () => board.call('POST', '/api/act', { key: row.key, type: 'archive', text: '', session: '', fp: row.fp })
    const first = await press()
    assert.equal(first.status, 200, first.body)
    const second = await press()
    assert.equal(second.status, 409, second.body)
    const undone = await board.call('POST', '/api/undo', { token: first.json().undoToken })
    assert.equal(undone.status, 200, undone.body)
    assert.equal(readFileSync(board.path, 'utf8'), initial)
  } finally { await board.close() }
})

// #2537: with no page open, a finished task a read found but could not save is saved by the next read, even when a newer report
// has replaced the block it came from. The disk's busy lock is switched by the test, not waited for.
test('#2537: with no page open, a finished task whose save failed still reaches the journal when a newer report replaces its block before the next read', { timeout: 60_000 }, async () => {
  const wait = async (isDone, what) => { for (let n = 0; n < 400; n += 1) { if (isDone()) return; await new Promise(done => setTimeout(done, 50)) } assert.fail(`timed out waiting for ${what}`) }
  const finished = '<!-- auto session=b6660001 agent=codex state=done updated=2026-12-10T11:59:30Z -->\n### Keep this finished task\n- [x] Finish synthetic report\n<!-- /auto session=b6660001 -->\n'
  const board = await startBoard('# Progress\n\n## demo\n### Hand kept\n- [ ] open\n', { faults: true })
  try {
    board.lockJournal(true)
    writeFileSync(board.path, `# Progress\n\n## demo\n${finished}`)
    await wait(() => board.journalFailures() > 0, 'the read that could not save')
    // The read has given up once its refused replaces stop coming; the next one starts only after the report below.
    for (let seen = -1; seen !== board.journalFailures();) { seen = board.journalFailures(); await new Promise(done => setTimeout(done, 700)) }
    // A newer report replaces the finished block before the next read; the disk is free again.
    writeFileSync(board.path, '# Progress\n\n## demo\n### Newer report\n- [~] working\n')
    board.lockJournal(false)
    const journal = join(board.dir, 'progress-journal-2026-12.md')
    await wait(() => existsSync(journal) && readFileSync(journal, 'utf8').includes('Keep this finished task'), 'the journal to hold the finished task')
    assert.equal((readFileSync(journal, 'utf8').match(/Keep this finished task/g) ?? []).length, 1, 'the task was saved twice')
  } finally { await board.close() }
})

// #2537, the journal cannot be read: a read that finds a finished task keeps its line before it gives up, so the task is saved once
// the journal can be read, even when a newer report has replaced its block. A folder where the journal should be makes the read fail.
test('#2537: a finished task found while the journal cannot be read is saved once the journal can be read, after its block is replaced', { timeout: 60_000 }, async () => {
  const wait = async (isDone, what) => { for (let n = 0; n < 400; n += 1) { if (isDone()) return; await new Promise(done => setTimeout(done, 50)) } assert.fail(`timed out waiting for ${what}`) }
  const finished = '<!-- auto session=b6660002 agent=codex state=done updated=2026-12-10T11:59:30Z -->\n### Keep this unread task\n- [x] Finish synthetic report\n<!-- /auto session=b6660002 -->\n'
  const board = await startBoard('# Progress\n\n## demo\n### Hand kept\n- [ ] open\n')
  try {
    const journal = join(board.dir, 'progress-journal-2026-12.md')
    mkdirSync(journal)
    writeFileSync(board.path, `# Progress\n\n## demo\n${finished}`)
    // This read finds the finished task and cannot read the journal; its answer may be an error.
    await board.call('GET', '/api/board?shelves=all').catch(() => {})
    // A newer report replaces the finished block, then the journal can be read again.
    writeFileSync(board.path, '# Progress\n\n## demo\n### Newer report\n- [~] working\n')
    rmSync(journal, { recursive: true, force: true })
    await board.call('GET', '/api/board?shelves=all').catch(() => {})
    await wait(() => existsSync(journal) && readFileSync(journal, 'utf8').includes('Keep this unread task'), 'the journal to hold the finished task')
    assert.equal((readFileSync(journal, 'utf8').match(/Keep this unread task/g) ?? []).length, 1, 'the task was saved twice')
  } finally { await board.close() }
})

// #2537, the save keeps failing: several reads in a row cannot save, and the task still reaches the journal once, when the disk is free.
test('#2537: a finished task whose journal save fails across several reads is saved once when the disk is free again', { timeout: 90_000 }, async () => {
  const wait = async (isDone, what) => { for (let n = 0; n < 400; n += 1) { if (isDone()) return; await new Promise(done => setTimeout(done, 50)) } assert.fail(`timed out waiting for ${what}`) }
  const finished = '<!-- auto session=b6660002 agent=codex state=done updated=2026-12-10T11:59:30Z -->\n### Keep this repeated task\n- [x] Finish synthetic report\n<!-- /auto session=b6660002 -->\n'
  const board = await startBoard('# Progress\n\n## demo\n### Hand kept\n- [ ] open\n', { faults: true })
  try {
    board.lockJournal(true)
    writeFileSync(board.path, `# Progress\n\n## demo\n${finished}`)
    await wait(() => board.journalFailures() > 0, 'the first read that could not save')
    for (const round of [1, 2, 3]) {
      const before = board.journalFailures()
      writeFileSync(board.path, `# Progress\n\n## demo\n${finished}### Hand kept ${round}\n- [ ] open\n`)
      await wait(() => board.journalFailures() > before, `read ${round + 1} to fail to save`)
    }
    board.lockJournal(false)
    writeFileSync(board.path, `# Progress\n\n## demo\n${finished}### Hand kept 4\n- [ ] open\n`)
    const journal = join(board.dir, 'progress-journal-2026-12.md')
    await wait(() => existsSync(journal) && readFileSync(journal, 'utf8').includes('Keep this repeated task'), 'the journal to hold the task')
    await new Promise(done => setTimeout(done, 1500))
    assert.equal((readFileSync(journal, 'utf8').match(/Keep this repeated task/g) ?? []).length, 1, 'the task was saved more than once')
  } finally { await board.close() }
})

// #2537, another writer: a line another process saved to the journal while the board's save was failing is not added a second time.
test('#2537: a finished task another writer saved to the journal before the retry is not saved twice', { timeout: 90_000 }, async () => {
  const wait = async (isDone, what) => { for (let n = 0; n < 400; n += 1) { if (isDone()) return; await new Promise(done => setTimeout(done, 50)) } assert.fail(`timed out waiting for ${what}`) }
  const one = (id, title) => `<!-- auto session=${id} agent=codex state=done updated=2026-12-10T11:59:30Z -->\n### ${title}\n- [x] Finish synthetic report\n<!-- /auto session=${id} -->\n`
  const board = await startBoard('# Progress\n\n## demo\n### Hand kept\n- [ ] open\n', { faults: true })
  try {
    board.lockJournal(true)
    // Two finished tasks are queued while the save fails.
    writeFileSync(board.path, `# Progress\n\n## demo\n${one('b6660003', 'Saved by someone else')}${one('b6660004', 'Only the queue has this')}`)
    await wait(() => board.journalFailures() > 0, 'the read that could not save')
    for (let seen = -1; seen !== board.journalFailures();) { seen = board.journalFailures(); await new Promise(done => setTimeout(done, 700)) }
    // Another writer saves the first task only (its own file write is not refused); then both blocks are replaced and the disk is free.
    const journal = join(board.dir, 'progress-journal-2026-12.md')
    writeFileSync(journal, '# Journal\n- 2026-12-10 11:59 · demo · Saved by someone else · Finish synthetic report\n')
    writeFileSync(board.path, '# Progress\n\n## demo\n### Newer report\n- [~] working\n')
    board.lockJournal(false)
    // The second task can only come from the queue, so once it is in the journal the retry has run.
    await wait(() => readFileSync(journal, 'utf8').includes('Only the queue has this'), 'the retry to save the queued task')
    const text = readFileSync(journal, 'utf8')
    assert.equal((text.match(/Saved by someone else/g) ?? []).length, 1, 'the first task was saved twice')
    assert.equal((text.match(/Only the queue has this/g) ?? []).length, 1, 'the second task was saved more than once')
  } finally { await board.close() }
})

const bulkBlock = n => `<!-- auto session=c${String(n).padStart(7, '0')} agent=codex state=done updated=2026-12-10T11:59:30Z -->\n### Bulk task ${n}\n- [x] Finish ${n}\n<!-- /auto session=c${String(n).padStart(7, '0')} -->\n`
const bulkWait = async (isDone, what, board = null) => { for (let n = 0; n < 600; n += 1) { if (isDone()) return; if (board !== null) await boardWarning(board); await new Promise(done => setTimeout(done, 100)) } assert.fail(`timed out waiting for ${what}`) }
// A refused save holds the board for a moment while it retries, so a request may be cut off; ask again.
const boardWarning = async board => { try { return ((await board.call('GET', '/api/board?shelves=all')).json().model.warning ?? '') } catch { return '' } }
const bulkTasks = journal => [...journal.matchAll(/Bulk task (\d+)/g)].map(one => Number(one[1]))

// #2537, a large read: more finished tasks than the queue holds, and the save works. None is let go.
test('#2537: a read that finds more finished tasks than the queue holds saves every one when the journal save works', { timeout: 120_000 }, async () => {
  const board = await startBoard('# Progress\n\n## demo\n### Hand kept\n- [ ] open\n', { faults: true })
  try {
    writeFileSync(board.path, `# Progress\n\n## demo\n${Array.from({ length: 230 }, (_, n) => bulkBlock(n)).join('')}`)
    const journal = join(board.dir, 'progress-journal-2026-12.md')
    await bulkWait(() => existsSync(journal) && bulkTasks(readFileSync(journal, 'utf8')).length >= 230, 'the journal to hold 230 tasks', board)
    await new Promise(done => setTimeout(done, 1500))
    const tasks = bulkTasks(readFileSync(journal, 'utf8'))
    assert.equal(tasks.length, 230, 'a task was saved twice or missed')
    assert.equal(new Set(tasks).size, 230)
    assert.doesNotMatch(await boardWarning(board), /The step history is missing/)
  } finally { await board.close() }
})

// #2537, the lines stay in the progress file: nothing is let go and the board does not say the history is incomplete.
test('#2537: finished tasks that stay in the progress file are not reported missing while the save fails', { timeout: 280_000 }, async () => {
  const board = await startBoard('# Progress\n\n## demo\n### Hand kept\n- [ ] open\n', { faults: true })
  const all = Array.from({ length: 230 }, (_, n) => bulkBlock(n)).join('')
  try {
    board.lockJournal(true)
    writeFileSync(board.path, `# Progress\n\n## demo\n${all}`)
    await bulkWait(() => board.journalFailures() > 0, 'the first read that could not save', board)
    for (let seen = -1; seen !== board.journalFailures();) { seen = board.journalFailures(); await new Promise(done => setTimeout(done, 700)) }
    for (const round of [1, 2]) {
      const before = board.journalFailures()
      writeFileSync(board.path, `# Progress\n\n## demo\n${all}### Hand kept ${round}\n- [ ] open\n`)
      await bulkWait(() => board.journalFailures() > before, `read ${round + 1} to fail to save`, board)
      for (let seen = -1; seen !== board.journalFailures();) { seen = board.journalFailures(); await new Promise(done => setTimeout(done, 700)) }
      assert.doesNotMatch(await boardWarning(board), /The step history is missing/)
    }
    board.lockJournal(false)
    writeFileSync(board.path, `# Progress\n\n## demo\n${all}### Hand kept 4\n- [ ] open\n`)
    const journal = join(board.dir, 'progress-journal-2026-12.md')
    await bulkWait(() => existsSync(journal) && bulkTasks(readFileSync(journal, 'utf8')).length >= 230, 'the journal to hold 230 tasks', board)
    await new Promise(done => setTimeout(done, 1500))
    const tasks = bulkTasks(readFileSync(journal, 'utf8'))
    assert.equal(tasks.length, 230, 'a task was saved twice or missed')
    assert.equal(new Set(tasks).size, 230)
    assert.doesNotMatch(await boardWarning(board), /The step history is missing/)
  } finally { await board.close() }
})

// #2537, the month changes while the save keeps failing: the retry of last month's journal fails too, and last month's queue is
// capped as this month's would be, once its blocks are gone.
test('#2537: a journal save that keeps failing across a change of month still holds last month\'s queue bounded', { timeout: 280_000 }, async () => {
  const board = await startBoard('# Progress\n\n## demo\n### Hand kept\n- [ ] open\n', { faults: true, clock: true })
  try {
    board.setClock(Date.parse('2026-12-31T12:00:00Z'))
    board.lockJournal(true)
    const settle = async () => { for (let seen = -1; seen !== board.journalFailures();) { seen = board.journalFailures(); await new Promise(done => setTimeout(done, 700)) } }
    // On the last day of the month a read finds 230 finished tasks and cannot save them: they are all still in the file, so none is let go.
    writeFileSync(board.path, `# Progress\n\n## demo\n${Array.from({ length: 230 }, (_, n) => bulkBlock(n).replace('2026-12-10T11:59:30Z', '2026-12-31T11:59:30Z')).join('')}`)
    await bulkWait(() => board.journalFailures() > 0, 'the read that could not save', board)
    await settle()
    // The next month: a newer report replaces every finished block, and the retry of December's journal fails again.
    board.setClock(Date.parse('2027-01-10T12:00:00Z'))
    const before = board.journalFailures()
    writeFileSync(board.path, '# Progress\n\n## demo\n### Newer report\n- [~] working\n')
    await bulkWait(() => board.journalFailures() > before, 'the January read that could not save', board)
    await settle()
    // Each read retries the failing save, so a request can take a while: the wait is bounded by time, not by count.
    let text = ''
    for (const until = Date.now() + 60_000; Date.now() < until && !/The step history is missing 30 finished tasks/.test(text);) { text = await boardWarning(board); await new Promise(done => setTimeout(done, 300)) }
    assert.match(text, /The step history is missing 30 finished tasks/)
    // The disk is free: December's journal gets the newest 200.
    board.lockJournal(false)
    writeFileSync(board.path, '# Progress\n\n## demo\n### Newer report\n- [~] working again\n')
    const journal = join(board.dir, 'progress-journal-2026-12.md')
    await bulkWait(() => existsSync(journal) && bulkTasks(readFileSync(journal, 'utf8')).length >= 200, 'December\'s journal to hold the queue', board)
    await new Promise(done => setTimeout(done, 1500))
    assert.deepEqual([...new Set(bulkTasks(readFileSync(journal, 'utf8')))].sort((a, b) => a - b), Array.from({ length: 200 }, (_, n) => n + 30))
  } finally { await board.close() }
})

// #2537, the day or month changes while the save keeps failing and the finished blocks stay in the file: a read finds only the
// tasks finished today, yet none of the queued lines is let go, and every one is saved once the disk is free.
const keptAcrossDays = async ({ finished, later, project = 'demo', title = n => `Bulk task ${n}`, journalName }) => {
  const board = await startBoard('# Progress\n\n## demo\n### Hand kept\n- [ ] open\n', { faults: true, clock: true })
  try {
    board.setClock(Date.parse(finished))
    board.lockJournal(true)
    const settle = async () => { for (let seen = -1; seen !== board.journalFailures();) { seen = board.journalFailures(); await new Promise(done => setTimeout(done, 700)) } }
    const blocks = `# Progress\n\n## ${project}\n${Array.from({ length: 230 }, (_, n) => bulkBlock(n).replace('2026-12-10T11:59:30Z', new Date(Date.parse(finished) - 30_000).toISOString().replace('.000Z', 'Z')).replace(`### Bulk task ${n}\n`, `### ${title(n)}\n`)).join('')}`
    writeFileSync(board.path, blocks)
    await bulkWait(() => board.journalFailures() > 0, 'the read that could not save', board)
    await settle()
    board.setClock(Date.parse(later))
    const before = board.journalFailures()
    writeFileSync(board.path, `${blocks}\n## other\n### Hand kept\n- [ ] open\n`)
    await bulkWait(() => board.journalFailures() > before, 'the later read that could not save', board)
    await settle()
    assert.doesNotMatch(await boardWarning(board), /The step history is missing/)
    board.lockJournal(false)
    writeFileSync(board.path, `${blocks}\n## other\n### Hand kept\n- [ ] open again\n`)
    const journal = join(board.dir, journalName)
    await bulkWait(() => existsSync(journal) && bulkTasks(readFileSync(journal, 'utf8')).length >= 230, 'the journal to hold every task', board)
    await new Promise(done => setTimeout(done, 1500))
    const tasks = bulkTasks(readFileSync(journal, 'utf8'))
    assert.equal(tasks.length, 230, 'a task is missing or saved twice')
    assert.deepEqual([...new Set(tasks)].sort((a, b) => a - b), Array.from({ length: 230 }, (_, n) => n))
    assert.doesNotMatch(await boardWarning(board), /The step history is missing/)
  } finally { await board.close() }
}
test('#2537: finished tasks still in the file when the month changes during a failing save are all saved, none let go', { timeout: 280_000 }, () =>
  keptAcrossDays({ finished: '2026-12-31T12:00:00Z', later: '2027-01-01T12:00:00Z', journalName: 'progress-journal-2026-12.md' }))
// Names the journal rewrites (runs of spaces, a " · " inside, a project ending in " ·") still match their queued lines.
test('#2537: finished tasks still in the file when the day changes during a failing save are all saved, names the journal rewrites included', { timeout: 280_000 }, () =>
  keptAcrossDays({ finished: '2026-12-10T12:00:00Z', later: '2026-12-11T12:00:00Z', project: 'demo ·', title: n => `Bulk task ${n}  extra · part`, journalName: 'progress-journal-2026-12.md' }))

// #2537, memory bound: queued lines whose block is gone are capped at 200 per file after a failed save, oldest first; the lines let go
// are counted until the journal holds them.
test('#2537: a journal save that keeps failing holds a bounded queue and the board says finished tasks are missing', { timeout: 280_000 }, async () => {
  const board = await startBoard('# Progress\n\n## demo\n### Hand kept\n- [ ] open\n', { faults: true })
  try {
    board.lockJournal(true)
    writeFileSync(board.path, `# Progress\n\n## demo\n${Array.from({ length: 230 }, (_, n) => bulkBlock(n)).join('')}`)
    await bulkWait(() => board.journalFailures() > 0, 'the read that could not save', board)
    for (let seen = -1; seen !== board.journalFailures();) { seen = board.journalFailures(); await new Promise(done => setTimeout(done, 700)) }
    // A newer report replaces every finished block, so the 230 lines now live only in the queue.
    const before = board.journalFailures()
    writeFileSync(board.path, '# Progress\n\n## demo\n### Newer report\n- [~] working\n')
    await bulkWait(() => board.journalFailures() > before, 'another read that could not save', board)
    for (let seen = -1; seen !== board.journalFailures();) { seen = board.journalFailures(); await new Promise(done => setTimeout(done, 700)) }
    let text = ''
    for (let n = 0; n < 150 && !/The step history is missing 30 finished tasks/.test(text); n += 1) { text = await boardWarning(board); await new Promise(done => setTimeout(done, 300)) }
    assert.match(text, /The step history is missing 30 finished tasks/)
    // The disk is free: the queue saves the newest 200, and the 30 let go are still reported.
    board.lockJournal(false)
    writeFileSync(board.path, '# Progress\n\n## demo\n### Newer report\n- [~] working again\n')
    const journal = join(board.dir, 'progress-journal-2026-12.md')
    await bulkWait(() => existsSync(journal) && bulkTasks(readFileSync(journal, 'utf8')).length >= 200, 'the journal to hold the queue', board)
    await new Promise(done => setTimeout(done, 1500))
    const saved = readFileSync(journal, 'utf8')
    const tasks = bulkTasks(saved)
    assert.equal(tasks.length, 200, 'the journal does not hold exactly the queue')
    assert.deepEqual([...new Set(tasks)].sort((a, b) => a - b), Array.from({ length: 200 }, (_, n) => n + 30), 'the queue did not keep the newest 200 and let go the oldest 30')
    assert.match(await boardWarning(board), /The step history is missing 30 finished tasks/)
    // Another writer saves the 30 that were let go; the next read sees them in the journal and the warning goes.
    const template = saved.split('\n').find(line => /Bulk task 30\b/.test(line))
    assert.ok(template, 'no saved line to copy the format from')
    const others = Array.from({ length: 30 }, (_, n) => template.replace(/Bulk task 30\b/, `Bulk task ${n}`).replace(/Finish 30\b/, `Finish ${n}`))
    writeFileSync(journal, `${saved.replace(/\n*$/, '\n')}${others.join('\n')}\n`)
    writeFileSync(board.path, '# Progress\n\n## demo\n### Newer report\n- [~] working once more\n')
    let after = 'The step history is missing'
    for (let n = 0; n < 150 && /The step history is missing/.test(after); n += 1) { await new Promise(done => setTimeout(done, 300)); after = await boardWarning(board) }
    assert.doesNotMatch(after, /The step history is missing/)
  } finally { await board.close() }
})
// Archive now (#2539): what the notice says about a task that moved with its block, one that stays with a block that has not ended, and an open task that went with a finished one.
const BLOCKS = [
  '# Progress', '', '## demo',
  '<!-- auto session=e1110001 agent=claude state=ended updated=2026-12-05T10:00:00Z -->', '### Finished piece A', '- [x] step', '### Open piece B', '- [ ] step', '<!-- /auto session=e1110001 -->', '',
  '<!-- auto session=d2220001 agent=claude state=done updated=2026-12-10T11:00:00Z -->', '### Finished piece C', '- [x] step', '### Finished piece D', '- [x] step', '<!-- /auto session=d2220001 -->', '',
  '<!-- auto session=w3330001 agent=codex state=working updated=2026-12-10T11:58:00Z -->', '### Working piece', '- [~] step', '### Shipped the report', '- [x] step', '<!-- /auto session=w3330001 -->', '',
].join('\n')

const archiveAll = async board => {
  const model = (await board.call('GET', '/api/board?shelves=all')).json().model
  return board.call('POST', '/api/archive-shown', { rows: keyed(model.finished.filter(row => row.canArchive)) })
}

test('#2539: Archive now counts the tasks that moved, never says a task that moved with its block was not archived, and says why a task in a live block stayed', { timeout: 40_000 }, async () => {
  const board = await startBoard(BLOCKS)
  try {
    const before = readFileSync(board.path, 'utf8')
    const pressed = await archiveAll(board)
    assert.equal(pressed.status, 200, pressed.body)
    const note = pressed.json().note
    // Piece A, B, C and D left the board; the working session's task stays and the notice says why.
    assert.match(note, /^Archived 4 tasks\./, note)
    assert.doesNotMatch(note, /“Finished piece [AD]”/, note)
    assert.match(note, /“Open piece B” was still open and went with its session\./, note)
    assert.match(note, /“Shipped the report” was not archived: It is part of a session that has not ended yet/, note)
    assert.doesNotMatch(note, /Could not find that task/, note)
    const after = readFileSync(board.path, 'utf8')
    assert.ok(!/Finished piece|Open piece B/.test(after) && after.includes('Shipped the report'), after)
    const undone = await board.call('POST', '/api/undo', { token: pressed.json().undoToken })
    assert.equal(undone.status, 200, undone.body)
    assert.equal(readFileSync(board.path, 'utf8'), before)
  } finally { await board.close() }
})

test('the line after Undo of Archive now names every task that came back, a task that went along with its session too (#2578)', { timeout: 40_000 }, async () => {
  const board = await startBoard(BLOCKS)
  try {
    const pressed = await archiveAll(board)
    assert.equal(pressed.status, 200, pressed.body)
    assert.match(pressed.json().note, /“Open piece B” was still open and went with its session\./, pressed.json().note)
    const undone = await board.call('POST', '/api/undo', { token: pressed.json().undoToken })
    assert.equal(undone.status, 200, undone.body)
    const line = undone.json().note
    const named = line.match(/^Restored “(.*)”\.$/)?.[1]?.split(', ').sort()
    assert.deepEqual(named, ['Finished piece A', 'Finished piece C', 'Finished piece D', 'Open piece B'], line)
  } finally { await board.close() }
})

test('#2539: a finished task that shares a block with an open task of a session that is working now stays, and the notice says why', { timeout: 40_000 }, async () => {
  const initial = ['# Progress', '', '## demo',
    '<!-- auto session=f4440001 agent=claude state=working updated=2026-12-10T11:59:30Z -->', '### Epsilon running', '- [~] step', '### Epsilon finished', '- [x] step', '<!-- /auto session=f4440001 -->', ''].join('\n')
  const board = await startBoard(initial)
  try {
    const rows = await finishedRows(board, 'Epsilon finished')
    assert.equal(rows.length, 1)
    const pressed = await board.call('POST', '/api/archive-shown', { rows })
    assert.equal(pressed.status, 409, pressed.body)
    assert.match(pressed.json().note, /^“Epsilon finished” was not archived: It is part of a session that has not ended yet/, pressed.json().note)
    assert.equal(readFileSync(board.path, 'utf8'), initial)
  } finally { await board.close() }
})

test('#2539 (review): a task in a working block quiet for 14 h is told to archive its session, not to wait, because that session row archives now', { timeout: 40_000 }, async () => {
  const initial = ['# Progress', '', '## demo',
    '<!-- auto session=f4440001 agent=claude state=working updated=2026-12-09T22:00:00Z -->', '### Epsilon running', '- [~] step', '### Epsilon finished', '- [x] step', '<!-- /auto session=f4440001 -->', ''].join('\n')
  const board = await startBoard(initial)
  try {
    const rows = await finishedRows(board, 'Epsilon finished')
    assert.equal(rows.length, 1)
    const pressed = await board.call('POST', '/api/archive-shown', { rows })
    assert.equal(pressed.status, 409, pressed.body)
    assert.match(pressed.json().note, /^“Epsilon finished” was not archived: It is kept with the other tasks of its session; archive that session to move it\./, pressed.json().note)
    assert.doesNotMatch(pressed.json().note, /has not ended yet/, pressed.json().note)
  } finally { await board.close() }
})

test('#2539 (review): an older twin block that leaves with the pressed one has its first open task named, because no row of the press named it', { timeout: 40_000 }, async () => {
  const older = '<!-- auto session=aa112233 agent=codex resume=tok-twin-1 state=ended updated=2026-12-10T11:45:00Z -->\n### Twin task\n- [x] First twin step\n- [ ] Open twin\n<!-- /auto session=aa112233 -->'
  const newer = '<!-- auto session=bb445566 agent=codex resume=tok-twin-1 state=ended updated=2026-12-10T11:50:00Z -->\n### Twin task\n- [x] First twin step\n- [x] Second twin step\n- [ ] Finish twin\n<!-- /auto session=bb445566 -->'
  const board = await startBoard(`# Progress\n\n## beta\n${older}\n\n## gamma\n${newer}\n`)
  try {
    const row = await board.rowOf('Twin task')
    assert.ok(row && row.canArchive)
    const pressed = await board.call('POST', '/api/archive-shown', { rows: [{ key: row.key, fp: row.fp }] })
    assert.equal(pressed.status, 200, pressed.body)
    assert.ok(!readFileSync(board.path, 'utf8').includes('Twin'), readFileSync(board.path, 'utf8'))
    assert.match(pressed.json().note, /^Archived 2 tasks\. “Twin task” was still open and went with its session\.$/, pressed.json().note)
  } finally { await board.close() }
})

test('#2539: a finished task of a stopped session takes its open task along, and the notice names that task', { timeout: 40_000 }, async () => {
  const initial = ['# Progress', '', '## demo',
    '<!-- auto session=a5550001 agent=claude state=waiting updated=2026-12-09T21:00:00Z -->', '### Zeta finished', '- [x] step', '### Zeta open', '- [ ] step', '<!-- /auto session=a5550001 -->', ''].join('\n')
  const board = await startBoard(initial)
  try {
    const rows = await finishedRows(board, 'Zeta finished')
    assert.equal(rows.length, 1)
    const pressed = await board.call('POST', '/api/archive-shown', { rows })
    assert.equal(pressed.status, 200, pressed.body)
    assert.match(pressed.json().note, /^Archived 2 tasks\. “Zeta open” was still open and went with its session\.$/, pressed.json().note)
    assert.ok(!readFileSync(board.path, 'utf8').includes('Zeta'), 'a task of the block stayed')
  } finally { await board.close() }
})

test('#2539: the notice about tasks that went with their session reads in all three languages and names the tasks', async () => {
  const { STRINGS } = await import('../hooks/strings.ts')
  for (const lang of ['en', 'zh-TW', 'zh-CN']) {
    const words = STRINGS[lang]
    const one = words.archiveAlongOpen(['One task'])
    const many = words.archiveAlongOpen(['A', 'B', 'C', 'D', 'E'])
    assert.ok(one.includes('One task'), `${lang}: ${one}`)
    assert.ok(many.includes('A') && many.includes('C') && !many.includes('D') && /[25]/.test(many), `${lang}: ${many}`)
    assert.ok(words.archiveInLiveBlock.length > 0 && words.archiveInBlock.length > 0 && words.archiveInLiveBlock !== words.archiveInBlock)
  }
  assert.match(STRINGS['zh-TW'].archiveAlongOpen(['甲']), /「甲」還沒做完/)
  assert.match(STRINGS['zh-CN'].archiveAlongOpen(['甲']), /「甲」还没做完/)
})

// #2539 (round 3): which task a row of the press names is the one takeTask resolved for it, so a twin that shares a session id,
// a hand-kept task inside a block, and a block with a step before its heading are each told as the file went.
const stamp = (session, resume, updated, body, state = 'ended') => `<!-- auto session=${session} agent=codex${resume === null ? '' : ` resume=${resume}`} state=${state} updated=${updated} -->\n${body}\n<!-- /auto session=${session} -->`
const rowsByKey = async board => {
  const model = (await board.call('GET', '/api/board?shelves=all')).json().model
  const all = [...model.groups.flatMap(group => group.rows), ...model.finished, ...model.recent, ...model.stopped]
  return key => { const row = all.find(one => one.key === key); assert.ok(row && row.canArchive, `${key}: ${JSON.stringify(all.map(one => one.key))}`); return { key: row.key, fp: row.fp } }
}
const pressKeys = async (board, ...keys) => {
  const row = await rowsByKey(board)
  return board.call('POST', '/api/archive-shown', { rows: keys.map(row) })
}
const TWIN_OLDER = stamp('aa112233', 'tok-twin-9', '2026-12-10T11:45:00Z', '### Twin task\n- [x] First twin step\n- [ ] Open twin')
const TWIN_NEWER = stamp('aa112233', 'tok-twin-9', '2026-12-10T11:50:00Z', '### Twin task\n- [x] First twin step\n- [x] Second twin step')
const SAME_ID = `# Progress\n\n## beta\n${TWIN_OLDER}\n\n${TWIN_NEWER}\n`

test('#2539 (round 3): two blocks with one session id, the newer pressed and the older swept: the older block\'s open first task is named', { timeout: 40_000 }, async () => {
  const board = await startBoard(SAME_ID)
  try {
    const pressed = await pressKeys(board, 'row:beta::Twin task')
    assert.equal(pressed.status, 200, pressed.body)
    assert.equal(pressed.json().note, 'Archived 2 tasks. “Twin task” was still open and went with its session.')
    assert.ok(!readFileSync(board.path, 'utf8').includes('Twin'), readFileSync(board.path, 'utf8'))
  } finally { await board.close() }
})

// The page folds blocks that share an agent and a resume id into one row, so a press names the newer one; takeTasks is asked
// directly for the cases a page cannot send, where each block of the pair is a row of the same press.
const headingsOf = text => linesOf(text).flatMap((line, at) => (line === '### Twin task' ? [at] : []))
const twinRef = line => ({ project: 'beta', title: 'Twin task', line, session: 'aa112233' })
const pressedBy = order => {
  const [older, newer] = headingsOf(SAME_ID)
  const got = takeTasks(SAME_ID, order.map(which => twinRef(which === 'older' ? older : newer)), NOW)
  return { got, older, newer }
}

test('#2539 (round 3): the same pair with both rows pressed has both first tasks as pressed, whichever row comes first', () => {
  for (const order of [['older', 'newer'], ['newer', 'older']]) {
    const { got, older, newer } = pressedBy(order)
    assert.deepEqual([...got.pressed].sort((a, b) => a - b), [older, newer], order.join())
    assert.equal(got.spans.length, 2, order.join())
    assert.equal(got.taken.length, 2, order.join())
    assert.ok(!got.text.includes('Twin'), got.text)
  }
})

test('#2539 (round 3): a newer block pressed alone has only its own heading as pressed, the older twin it swept is not', () => {
  const { got, newer } = pressedBy(['newer'])
  assert.deepEqual(got.pressed, [newer])
  assert.equal(got.spans.length, 2)
})

test('#2539 (round 3): two blocks with one session id and no resume id are two rows, and pressing both counts both and names nothing', { timeout: 40_000 }, async () => {
  const older = stamp('aa112233', null, '2026-12-10T11:45:00Z', '### Twin older\n- [x] a\n- [ ] Open twin')
  const newer = stamp('aa112233', null, '2026-12-10T11:50:00Z', '### Twin newer\n- [x] a')
  for (const order of [['Twin older', 'Twin newer'], ['Twin newer', 'Twin older']]) {
    const board = await startBoard(`# Progress\n\n## beta\n${older}\n\n${newer}\n`)
    try {
      const pressed = await pressKeys(board, ...order.map(title => `row:beta::${title}`))
      assert.equal(pressed.status, 200, pressed.body)
      assert.equal(pressed.json().note, 'Archived 2 tasks.', order.join())
    } finally { await board.close() }
  }
})

test('#2539 (round 3): a twin with another session id but the same agent and resume id, swept by the pressed row, has its first task named', { timeout: 40_000 }, async () => {
  const older = stamp('cc778899', 'tok-twin-8', '2026-12-10T11:45:00Z', '### Twin older\n- [x] a\n- [ ] still open')
  const newer = stamp('dd001122', 'tok-twin-8', '2026-12-10T11:50:00Z', '### Twin newer\n- [x] a\n- [x] b')
  const board = await startBoard(`# Progress\n\n## beta\n${older}\n\n${newer}\n`)
  try {
    const pressed = await pressKeys(board, 'row:beta::Twin newer')
    assert.equal(pressed.status, 200, pressed.body)
    assert.equal(pressed.json().note, 'Archived 2 tasks. “Twin older” was still open and went with its session.')
  } finally { await board.close() }
})

test('#2539 (round 3): a pressed block that holds a later hand-kept open task names that task, and not the block\'s own', { timeout: 40_000 }, async () => {
  const block = stamp('ee334455', null, '2026-12-10T11:50:00Z', '### Own piece\n- [x] a\n- [ ] own open step\n### Later open\n- [ ] later step')
  const board = await startBoard(`# Progress\n\n## beta\n${block}\n`)
  try {
    const pressed = await pressKeys(board, 'row:beta::Own piece')
    assert.equal(pressed.status, 200, pressed.body)
    assert.equal(pressed.json().note, 'Archived 2 tasks. “Later open” was still open and went with its session.')
  } finally { await board.close() }
})

test('#2539 (round 3): a hand-kept row pressed together with its block, which leaves, is never told it was not archived', { timeout: 40_000 }, async () => {
  const block = stamp('ee334455', null, '2026-12-10T11:50:00Z', '### Own piece\n- [x] a\n### Kept inside\n- [x] b')
  const board = await startBoard(`# Progress\n\n## beta\n${block}\n`)
  try {
    const pressed = await pressKeys(board, 'row:beta::Own piece', 'row:beta::Kept inside')
    assert.equal(pressed.status, 200, pressed.body)
    assert.equal(pressed.json().note, 'Archived 2 tasks.')
    assert.doesNotMatch(pressed.json().note, /not archived/)
  } finally { await board.close() }
})

test('#2539 (round 3): a hand-kept row alone in an ended block that stays is told to archive the session', { timeout: 40_000 }, async () => {
  const { STRINGS } = await import('../hooks/strings.ts')
  const block = stamp('ee334455', null, '2026-12-10T11:50:00Z', '### Own piece\n- [x] a\n### Kept inside\n- [x] b')
  const board = await startBoard(`# Progress\n\n## beta\n${block}\n`)
  try {
    const before = readFileSync(board.path, 'utf8')
    const pressed = await pressKeys(board, 'row:beta::Kept inside')
    assert.equal(pressed.status, 409, pressed.body)
    assert.equal(pressed.json().note, `“Kept inside” was not archived: ${STRINGS.en.archiveInBlock}`)
    assert.equal(readFileSync(board.path, 'utf8'), before)
  } finally { await board.close() }
})

test('#2539 (round 3): a hand-kept row alone in a block whose session is working now is told to wait', { timeout: 40_000 }, async () => {
  const { STRINGS } = await import('../hooks/strings.ts')
  const block = stamp('ee334455', null, '2026-12-10T11:59:30Z', '### Own piece\n- [~] a\n### Kept inside\n- [x] b', 'working')
  const board = await startBoard(`# Progress\n\n## beta\n${block}\n`)
  try {
    const pressed = await pressKeys(board, 'row:beta::Kept inside')
    assert.equal(pressed.status, 409, pressed.body)
    assert.equal(pressed.json().note, `“Kept inside” was not archived: ${STRINGS.en.archiveInLiveBlock}`)
  } finally { await board.close() }
})

test('#2539 (round 3): a hand-kept row alone in an older twin that still looks live is told to archive the session, as that session\'s own row would', { timeout: 40_000 }, async () => {
  const { STRINGS } = await import('../hooks/strings.ts')
  const older = stamp('ff556677', 'tok-twin-7', '2026-12-10T11:59:00Z', '### Old runner\n- [~] a\n### Kept inside\n- [x] b', 'working')
  const newer = stamp('ff889900', 'tok-twin-7', '2026-12-10T11:59:50Z', '### New runner\n- [~] a', 'working')
  const board = await startBoard(`# Progress\n\n## beta\n${older}\n\n${newer}\n`)
  try {
    const pressed = await pressKeys(board, 'row:beta::Kept inside')
    assert.equal(pressed.status, 409, pressed.body)
    assert.equal(pressed.json().note, `“Kept inside” was not archived: ${STRINGS.en.archiveInBlock}`)
  } finally { await board.close() }
})

test('#2539 (round 3): a plain hand-kept task outside any block moves alone, with nothing named as gone along', { timeout: 40_000 }, async () => {
  const board = await startBoard('# Progress\n\n## beta\n### Plain done\n- [x] a\n')
  try {
    const pressed = await pressKeys(board, 'row:beta::Plain done')
    assert.equal(pressed.status, 200, pressed.body)
    assert.equal(pressed.json().note, 'Archived 1 task.')
  } finally { await board.close() }
})

test('#2539 (round 3): a block with a step before any heading names all its open tasks as gone along', { timeout: 40_000 }, async () => {
  const block = stamp('ee334455', null, '2026-12-10T11:50:00Z', '- [x] loose step first\n### Open piece\n- [ ] b\n### Headed piece\n- [x] a')
  const board = await startBoard(`# Progress\n\n## beta\n${block}\n`)
  try {
    const pressed = await pressKeys(board, 'row:beta::(unnamed)')
    assert.equal(pressed.status, 200, pressed.body)
    assert.equal(pressed.json().note, 'Archived 2 tasks. “Open piece” was still open and went with its session.')
  } finally { await board.close() }
})

// #2548: each archive the board makes notes the session and a hash of the block it took out, in one small file beside progress.md,
// so the plugin does not write that session's same finished block again; Undo takes the note out.
const notesFile = board => join(board.dir, 'progress-archived-sessions.json')
const notesOf = board => (existsSync(notesFile(board)) ? JSON.parse(readFileSync(notesFile(board), 'utf8')).notes : [])
const finished = (session, title) => `<!-- auto session=${session} agent=claude state=done updated=2026-12-10T11:50:00Z -->\n### ${title}\n- [x] First step\n<!-- /auto session=${session} -->\n`

test('#2548: a bulk archive notes each session block it took out, and its Undo takes the notes out', { timeout: 40_000 }, async () => {
  const board = await startBoard(`# Progress\n\n## alpha\n${finished('a1110001', 'Alpha one')}\n${finished('a1110002', 'Alpha two')}\n`)
  try {
    const shown = await finishedRows(board, 'Alpha one', 'Alpha two')
    assert.equal(shown.length, 2)
    const pressed = await board.call('POST', '/api/archive-shown', { rows: shown })
    assert.equal(pressed.status, 200, pressed.body)
    assert.deepEqual(notesOf(board).map(note => note.session).sort(), ['a1110001', 'a1110002'])
    assert.ok(notesOf(board).every(note => /^[0-9a-f]{64}$/.test(note.hash) && note.at === NOW && note.agent === 'claude' && note.resume === null))
    const undone = await board.call('POST', '/api/undo', { token: pressed.json().undoToken })
    assert.equal(undone.status, 200, undone.body)
    assert.deepEqual(notesOf(board), [])
  } finally { await board.close() }
})

test('#2548: a row’s Archive notes the session block it took out, and its Undo takes the note out', { timeout: 40_000 }, async () => {
  const board = await startBoard(`# Progress\n\n## alpha\n${finished('a1110001', 'Alpha one')}\n${finished('a1110002', 'Alpha two')}\n`)
  try {
    const [row] = await finishedRows(board, 'Alpha one')
    const pressed = await board.call('POST', '/api/act', { key: row.key, type: 'archive', text: '', session: '', fp: row.fp })
    assert.equal(pressed.status, 200, pressed.body)
    assert.deepEqual(notesOf(board).map(note => note.session), ['a1110001'])
    const undone = await board.call('POST', '/api/undo', { token: pressed.json().undoToken })
    assert.equal(undone.status, 200, undone.body)
    assert.deepEqual(notesOf(board), [])
  } finally { await board.close() }
})

test('#2548: Archive now notes the session blocks it took out', { timeout: 40_000 }, async () => {
  const board = await startBoard(`# Progress\n\n## alpha\n${finished('a1110001', 'Alpha one')}\n## beta\n${finished('b2220001', 'Beta one')}\n`)
  try {
    const pressed = await board.call('POST', '/api/tidy', {})
    assert.equal(pressed.status, 200, pressed.body)
    assert.ok(!readFileSync(board.path, 'utf8').includes('Alpha one'))
    assert.deepEqual(notesOf(board).map(note => note.session).sort(), ['a1110001', 'b2220001'])
  } finally { await board.close() }
})

test('#2548: a note has no time limit, and a count over 2000 drops the oldest when another is added', { timeout: 40_000 }, async () => {
  const old = { agent: 'claude', session: 'dead0001', resume: null, hash: 'x', at: NOW - 400 * 86_400_000 }
  const recent = Array.from({ length: 1998 }, (_, at) => ({ agent: 'claude', session: `keep${String(at).padStart(4, '0')}`, resume: null, hash: 'y', at: NOW - 1000 }))
  const board = await startBoard(`# Progress\n\n## alpha\n${finished('a1110001', 'Alpha one')}\n`)
  try {
    writeFileSync(notesFile(board), JSON.stringify({ version: 1, notes: [old, ...recent] }))
    const pressed = await board.call('POST', '/api/tidy', {})
    assert.equal(pressed.status, 200, pressed.body)
    const notes = notesOf(board)
    assert.equal(notes.length, 2000)
    assert.ok(notes.some(note => note.session === 'dead0001'), 'a year old note stayed')
    assert.equal(notes.at(-1).session, 'a1110001')
    writeFileSync(notesFile(board), JSON.stringify({ version: 1, notes: [{ ...old, session: 'dead0002' }, old, ...recent] }))
    writeFileSync(board.path, `# Progress\n\n## alpha\n${finished('a1110002', 'Alpha two')}\n`)
    assert.equal((await board.call('POST', '/api/tidy', {})).status, 200)
    const trimmed = notesOf(board)
    assert.equal(trimmed.length, 2000)
    assert.ok(!trimmed.some(note => note.session === 'dead0002'), 'the oldest was dropped')
  } finally { await board.close() }
})

test('#2548: a note file that cannot be read is left as it is by an archive, which still archives the block', { timeout: 40_000 }, async () => {
  for (const bad of ['{ not json', '{"version":2,"notes":[]}']) {
    const board = await startBoard(`# Progress\n\n## alpha\n${finished('a1110001', 'Alpha one')}\n`)
    try {
      writeFileSync(notesFile(board), bad)
      const pressed = await board.call('POST', '/api/tidy', {})
      assert.equal(pressed.status, 200, pressed.body)
      assert.ok(!readFileSync(board.path, 'utf8').includes('Alpha one'))
      assert.equal(readFileSync(notesFile(board), 'utf8'), bad)
    } finally { await board.close() }
  }
})

test('#2548: an archive notes Claude Code’s own finished blocks only, not another agent’s or a run’s', { timeout: 40_000 }, async () => {
  const other = finished('c3330001', 'Codex one').replace('agent=claude', 'agent=codex')
  const run = finished('d4440001', 'Run one').replace('agent=claude', 'agent=claude origin=run')
  const board = await startBoard(`# Progress\n\n## alpha\n${finished('a1110001', 'Alpha one')}\n${other}\n${run}\n`)
  try {
    const pressed = await board.call('POST', '/api/tidy', {})
    assert.equal(pressed.status, 200, pressed.body)
    assert.ok(!readFileSync(board.path, 'utf8').includes('Codex one'))
    assert.deepEqual(notesOf(board).map(note => note.session), ['a1110001'])
  } finally { await board.close() }
})

// Archive all in the Stopped header (#2682): the page sends the fingerprints of the rows its filter shows, and nothing else.
const stoppedModel = async board => (await board.call('GET', '/api/board?shelves=all')).json().model.stopped
const printsOf = rows => rows.map(row => { assert.ok(row.stoppedFp, `${row.title} has no fingerprint`); return row.stoppedFp })
const pressStopped = (board, fps, call = board.call) => call('POST', '/api/archive-stopped', { fps })
const undoOf = (board, pressed, call = board.call) => call('POST', '/api/undo', { token: pressed.json().undoToken })
const readBoth = board => [board.path, join(board.dir, ARCHIVE)].map(file => readFileSync(file, 'utf8'))
const codexBlock = (session, title, { state = 'ended', at = '2026-12-10T11:50:00Z', resume, step = '- [ ] Finish synthetic report' } = {}) =>
  `<!-- auto session=${session} agent=codex${resume === undefined ? '' : ` resume=${resume}`} state=${state} updated=${at} -->\n### ${title}\n${step}\n<!-- /auto session=${session} -->\n`
const FULL_ID = 'a1110001-2222-4333-8444-555566667777'

test('#2682: Archive all takes the sessions the page shows in one write of each file, and Undo puts both files back byte for byte', { timeout: 40_000 }, async () => {
  const board = await startBoard(`# Progress\n\n## alpha\n${ended('a1110001', 'Alpha one')}\n${ended('a1110002', 'Alpha two')}\n\n## beta\n${ended('b2220001', 'Beta one')}\n`, { faults: true })
  try {
    writeFileSync(join(board.dir, ARCHIVE), '# Progress archive\n\n## alpha · 2026-12-09\n### Earlier\n- [x] Kept\n')
    const before = readBoth(board)
    const pressed = await pressStopped(board, printsOf((await stoppedModel(board)).filter(row => row.project === 'alpha')))
    assert.equal(pressed.status, 200, pressed.body)
    assert.equal(pressed.json().note, 'Archived 2 tasks.')
    assert.deepEqual([board.renamesOf('progress.md'), board.renamesOf(ARCHIVE)], [1, 1], 'the press wrote each file once')
    const [left, archive] = readBoth(board)
    assert.ok(left.includes(ended('b2220001', 'Beta one')) && !left.includes('Alpha'), left)
    assert.ok(archive.includes('### Earlier') && archive.includes('### Alpha one') && archive.includes('### Alpha two'), archive)
    const undone = await undoOf(board, pressed)
    assert.equal(undone.status, 200, undone.body)
    assert.equal(undone.json().note, 'Restored 2 tasks.')
    assert.deepEqual(readBoth(board), before)
  } finally { await board.close() }
})

test('#2682: a session that works again, one that was edited and one whose project was renamed since the page drew them stay, and the answer counts them', { timeout: 40_000 }, async () => {
  const board = await startBoard(`# Progress\n\n## alpha\n${ended('a1110001', 'Goes')}\n${ended('a1110002', 'Works again')}\n${ended('a1110003', 'Edited').replace('- [ ]', '> Context: apple\n- [ ]')}\n\n## beta\n${ended('b2220001', 'Renamed')}\n`)
  try {
    const fps = printsOf(await stoppedModel(board))
    assert.equal(fps.length, 4)
    const works = ended('a1110002', 'Works again')
    writeFileSync(board.path, readFileSync(board.path, 'utf8')
      .replace(works, works.replace('state=ended updated=2026-12-10T11:50:00Z', 'state=working updated=2026-12-10T11:59:59Z'))
      .replace('> Context: apple', '> Context: pear').replace('## beta', '## gamma'))
    const drawn = readFileSync(board.path, 'utf8')
    const pressed = await pressStopped(board, fps)
    assert.equal(pressed.status, 200, pressed.body)
    assert.equal(pressed.json().note, 'Archived 1 task. 3 more were not archived: they changed just now.')
    assert.equal(readFileSync(board.path, 'utf8').replace(/\n+/g, '\n'), drawn.replace(ended('a1110001', 'Goes'), '').replace(/\n+/g, '\n'))
  } finally { await board.close() }
})

test('#2682: a project that is renamed while the press writes keeps its session on the board and out of the archive', { timeout: 40_000 }, async () => {
  const board = await startBoard(`# Progress\n\n## alpha\n${ended('a1110001', 'Goes')}\n\n## beta\n${ended('b2220001', 'Renamed')}\n`, { faults: true })
  try {
    const fps = printsOf(await stoppedModel(board))
    // Another program writes progress.md after the archive has both tasks and before the press replaces it.
    board.writeAfter(ARCHIVE, readFileSync(board.path, 'utf8').replace('## beta', '## gamma'), board.path)
    const pressed = await pressStopped(board, fps)
    assert.equal(pressed.status, 200, pressed.body)
    assert.equal(pressed.json().note, 'Archived 1 task. 1 more was not archived: it changed just now.')
    const [left, archive] = readBoth(board)
    assert.ok(left.includes('## gamma') && left.includes('### Renamed') && !left.includes('### Goes'), left)
    assert.ok(archive.includes('### Goes') && !archive.includes('### Renamed'), archive)
  } finally { await board.close() }
})

test('#2682: a session quiet for an hour that never said it ended stays for its own Archive; one quiet for 13 hours goes', { timeout: 40_000 }, async () => {
  const quiet = (session, title, at) => codexBlock(session, title, { state: 'working', at, resume: `${session}-2222-4333-8444-555566667777` })
  const board = await startBoard(`# Progress\n\n## alpha\n${quiet('a1110001', 'An hour ago', '2026-12-10T11:00:00Z')}\n${quiet('a1110002', 'Last night', '2026-12-09T23:00:00Z')}`)
  try {
    const rows = [await board.rowOf('An hour ago'), await board.rowOf('Last night')]
    assert.deepEqual(rows.map(row => [row.canArchive, row.stoppedFp !== undefined]), [[true, false], [true, true]])
    const pressed = await pressStopped(board, printsOf([rows[1]]))
    assert.equal(pressed.status, 200, pressed.body)
    const left = readFileSync(board.path, 'utf8')
    assert.ok(left.includes('### An hour ago') && !left.includes('### Last night'), left)
  } finally { await board.close() }
})

// The reply of one Codex session that asks, as its hook leaves it in the inbox.
const askReply = board => {
  const inbox = join(board.dir, 'progress-inbox'), file = join(inbox, `codex-turn-${NOW - 60_000}-1.json`)
  mkdirSync(inbox, { recursive: true })
  return { file, text: JSON.stringify({ session_id: FULL_ID, cwd: '/work/alpha', last_assistant_message: 'Blue or green?' }) }
}
const wholeModel = async board => (await board.call('GET', '/api/board?shelves=all')).json().model

test('#2682: a question that is only in the inbox keeps its session, or all of that agent\'s sessions without a full id when none is named', { timeout: 60_000 }, async () => {
  const others = `${codexBlock('c3330001', 'Other session', { resume: 'c3330001-2222-4333-8444-555566667777' })}\n${ended('d4440001', 'Other agent').replaceAll('agent=codex', 'agent=grok')}`
  // The board's own id of a Codex session is not the one its card in the inbox has, so the full id has to join them.
  assert.notEqual(blockId('codex', FULL_ID), 'a1110001')
  for (const resume of [FULL_ID, undefined]) {
    const board = await startBoard(`# Progress\n\n## alpha\n${codexBlock('a1110001', 'Asks', { resume })}\n${others}`)
    try {
      const fps = printsOf(await stoppedModel(board))
      assert.equal(fps.length, 3)
      // The reply comes after the page's read, so the board has to look at the press.
      const reply = askReply(board)
      writeFileSync(reply.file, reply.text)
      const pressed = await pressStopped(board, fps)
      assert.equal(pressed.status, 200, pressed.body)
      assert.equal(pressed.json().note, 'Archived 2 tasks. 1 more was not archived: it changed just now.')
      const stayed = await stoppedModel(board)
      assert.deepEqual(stayed.map(row => [row.title, row.canArchive, row.stoppedFp]), [['Asks', true, undefined]], 'the page offers no Archive all for it')
      assert.ok(JSON.stringify(await wholeModel(board)).includes('Blue or green?'), 'the question is still on the board')
      // The report was taken in and its file is gone; the board still lists the question from its own copy.
      rmSync(reply.file)
      assert.equal((await pressStopped(board, fps)).status, 409)
      assert.deepEqual((await stoppedModel(board)).map(row => [row.title, row.stoppedFp]), [['Asks', undefined]])
      assert.ok(JSON.stringify(await wholeModel(board)).includes('Blue or green?'), 'the question is still on the board without its file')
      const row = await board.rowOf('Asks')
      const single = await board.call('POST', '/api/act', { key: row.key, type: 'archive', text: '', session: '', fp: row.fp })
      assert.equal(single.status, 200, single.body)
      assert.ok(!readFileSync(board.path, 'utf8').includes('### Asks'), 'Archive on the row itself still takes it')
    } finally { await board.close() }
  }
})

test('#2682: a question the person has hidden keeps no session, also with its reply still in the inbox; shown again it does', { timeout: 60_000 }, async () => {
  for (const isShownAgain of [false, true]) {
    const board = await startBoard(`# Progress\n\n## alpha\n${codexBlock('a1110001', 'Asked before')}\n`)
    try {
      const reply = askReply(board), before = readFileSync(board.path, 'utf8')
      writeFileSync(reply.file, reply.text)
      const drawn = await wholeModel(board), ask = [...drawn.asks, ...drawn.reminder ?? [], ...drawn.older ?? []].find(one => one.text === 'Blue or green?')
      assert.deepEqual(drawn.stopped.map(row => row.stoppedFp), [undefined])
      assert.equal((await board.call('POST', '/api/act', { key: ask.key, type: 'hide' })).status, 200)
      const after = await wholeModel(board), fps = printsOf(after.stopped)
      assert.deepEqual(after.hidden.map(one => one.text), ['Blue or green?'])
      if (isShownAgain) assert.equal((await board.call('POST', '/api/act', { key: after.hidden[0].key, type: 'unhide' })).status, 200)
      const pressed = await pressStopped(board, fps)
      assert.equal(pressed.status, isShownAgain ? 409 : 200, pressed.body)
      if (!isShownAgain) assert.equal((await undoOf(board, pressed)).status, 200)
      assert.equal(readFileSync(board.path, 'utf8'), before)
      assert.equal((await wholeModel(board)).hidden?.length ?? 0, isShownAgain ? 0 : 1)
    } finally { await board.close() }
  }
})

test('#2682: a question that reaches the inbox while the press writes is on the board after it', { timeout: 40_000 }, async () => {
  const board = await startBoard(`# Progress\n\n## alpha\n${codexBlock('a1110001', 'Goes', { resume: FULL_ID })}\n`, { faults: true })
  try {
    const fps = printsOf(await stoppedModel(board)), reply = askReply(board)
    board.writeAfter(ARCHIVE, reply.text, reply.file)
    const pressed = await pressStopped(board, fps)
    assert.equal(pressed.status, 200, pressed.body)
    assert.ok(existsSync(reply.file), 'the reply came during the press')
    assert.ok(!readFileSync(board.path, 'utf8').includes('### Goes'), 'the session left')
    assert.ok(JSON.stringify(await wholeModel(board)).includes('Blue or green?'))
  } finally { await board.close() }
})

test('#2682: a copy of the session that may still work, under another project, does not leave with the one that ended', { timeout: 40_000 }, async () => {
  const copy = codexBlock('b2220001', 'Still at work', { state: 'working', at: '2026-12-10T11:54:00Z', resume: FULL_ID })
  const board = await startBoard(`# Progress\n\n## alpha\n${codexBlock('a1110001', 'Ended copy', { at: '2026-12-10T11:57:00Z', resume: FULL_ID })}\n\n## beta\n${copy}`)
  try {
    const row = (await stoppedModel(board)).find(one => one.title === 'Ended copy')
    const pressed = await pressStopped(board, printsOf([row]))
    assert.equal(pressed.status, 200, pressed.body)
    const [left, archive] = readBoth(board)
    assert.ok(left.includes(copy) && !left.includes('Ended copy'), left)
    assert.deepEqual([archive.match(/^### /gm)?.length, archive.includes('Still at work')], [1, false], archive)
    // The copy was there all along, so another write to the board does not stop Undo.
    const later = '\n## gamma\n### Came later\n- [ ] Something new\n'
    writeFileSync(board.path, left + later)
    assert.equal((await undoOf(board, pressed)).status, 200)
    const [now] = readBoth(board)
    assert.ok(now.includes('### Ended copy') && now.includes(copy.trim()) && now.includes(later.trim()), now)
  } finally { await board.close() }
})

test('#2682: a second press for the same rows takes nothing and keeps the first Undo', { timeout: 40_000 }, async () => {
  const board = await startBoard(`# Progress\n\n## alpha\n${ended('a1110001', 'Alpha one')}\n${ended('a1110002', 'Alpha two')}\n`)
  try {
    const before = readFileSync(board.path, 'utf8'), fps = printsOf(await stoppedModel(board))
    const first = await pressStopped(board, fps), second = await pressStopped(board, fps)
    assert.deepEqual([first.status, second.status, second.json().undoToken], [200, 409, undefined])
    assert.equal((await undoOf(board, first)).status, 200)
    assert.equal(readFileSync(board.path, 'utf8'), before)
  } finally { await board.close() }
})

test('#2682: Undo after other writes puts each session back at the end of its project and leaves what came later; a session that is on the board again refuses it', { timeout: 60_000 }, async () => {
  const [one, two, stays] = [ended('a1110001', 'Alpha one'), ended('b2220001', 'Beta one'), ended('b2220002', 'Beta two')]
  const start = `# Progress\n\n## alpha\n${one}\n\n## beta\n${two}\n${stays}`
  // An archived entry the person has edited since refuses it too: Undo would take the edit out of the archive.
  for (const [isBack, isEdited] of [[false, false], [true, false], [false, true]]) {
    const board = await startBoard(start)
    try {
      const pressed = await pressStopped(board, printsOf((await stoppedModel(board)).filter(row => row.title !== 'Beta two')))
      assert.equal(pressed.status, 200, pressed.body)
      const later = '\n## gamma\n### Came later\n- [ ] Something new\n', entry = '\n## gamma · 2026-12-10\n### Archived later\n- [x] Something old\n'
      writeFileSync(board.path, readFileSync(board.path, 'utf8') + later + (isBack ? `\n## alpha\n${one}` : ''))
      const kept = readFileSync(join(board.dir, ARCHIVE), 'utf8')
      writeFileSync(join(board.dir, ARCHIVE), (isEdited ? kept.replace('### Alpha one', '### Alpha one, my note') : kept) + entry)
      const drawn = readBoth(board), undone = await undoOf(board, pressed)
      assert.equal(drawn[1].includes('my note'), isEdited)
      if (isBack || isEdited) {
        assert.equal(undone.status, 409, undone.body)
        assert.equal(undone.json().note, 'Could not undo: the board or its archive changed after your press. The tasks are still in the archive.')
        assert.deepEqual(readBoth(board), drawn, 'a refused Undo writes nothing')
        continue
      }
      assert.equal(undone.status, 200, undone.body)
      const [now, archive] = readBoth(board)
      for (const block of [one, two, stays]) assert.equal(now.split(block.trim()).length, 2, now)
      assert.ok(now.indexOf('### Beta two') < now.indexOf('### Beta one') && now.indexOf('### Beta one') < now.indexOf('## gamma') && now.includes(later.trim()), now)
      assert.equal(now.split(/^## alpha$/m).length, 2, 'the project whose section went with its last task is made again, once')
      assert.ok(archive.includes(entry.trim()) && !archive.includes('### Alpha one') && !archive.includes('### Beta one'), archive)
    } finally { await board.close() }
  }
})

test('#2682: Undo is refused when the session is on the board again under another short id with the same full id', { timeout: 60_000 }, async () => {
  const left = codexBlock('a1110001', 'Left', { resume: FULL_ID }), other = codexBlock('c3330009', 'Another', { state: 'working', at: '2026-12-10T11:59:00Z', resume: 'c3330009-2222-4333-8444-555566667777' })
  const back = codexBlock('c3330009', 'Back', { state: 'working', resume: FULL_ID }), asClaude = block => block.replace('agent=codex', 'agent=claude')
  for (const [what, before, after, was = left] of [
    ['a new short id', '', back],
    ['a short id that another session had', other, back],
    ['a block that names no agent, which is Claude\'s', '', back.replace(' agent=codex', ''), asClaude(left)],
  ]) {
    const board = await startBoard(`# Progress\n\n## alpha\n${was}\n## beta\n${before}\n### Kept by hand\n- [ ] Open\n`)
    try {
      const pressed = await pressStopped(board, printsOf([await board.rowOf('Left')]))
      assert.equal(pressed.status, 200, `${what}: ${pressed.body}`)
      const now = readFileSync(board.path, 'utf8')
      writeFileSync(board.path, before === '' ? now.replace('### Kept by hand', `${after}\n### Kept by hand`) : now.replace(before.trim(), after.trim()))
      const drawn = readBoth(board), undone = await undoOf(board, pressed)
      assert.ok(drawn[0].includes('### Back'), what)
      assert.equal(undone.status, 409, `${what}: ${undone.body}`)
      assert.equal(undone.json().note, 'Could not undo: the board or its archive changed after your press. The tasks are still in the archive.')
      assert.deepEqual(readBoth(board), drawn, `${what}: a refused Undo writes nothing`)
    } finally { await board.close() }
  }
})

test('#2682: a board with Windows line endings is the same, byte for byte, after Archive all and Undo', { timeout: 40_000 }, async () => {
  const board = await startBoard(`# Progress\n\n## alpha\n${ended('a1110001', 'Alpha one')}\n${ended('a1110002', 'Alpha two')}\n`.replace(/\n/g, '\r\n'))
  try {
    const before = readFileSync(board.path)
    const pressed = await pressStopped(board, printsOf(await stoppedModel(board)))
    assert.equal(pressed.status, 200, pressed.body)
    assert.equal((await undoOf(board, pressed)).status, 200)
    assert.ok(readFileSync(board.path).equals(before))
  } finally { await board.close() }
})

test('#2682: 600 stopped sessions leave in one press from the page on the network, and Undo brings them back', { timeout: 90_000 }, async () => {
  const idOf = n => `e${String(n).padStart(7, '0')}`
  const board = await startBoard(`# Progress\n\n## alpha\n${Array.from({ length: 600 }, (_, n) => ended(idOf(n), `Task ${n}`)).join('\n')}`, { faults: true, lan: true })
  try {
    const before = readFileSync(board.path, 'utf8'), rows = await stoppedModel(board)
    assert.equal(rows.length, 600)
    const pressed = await pressStopped(board, printsOf(rows), board.lanCall)
    assert.equal(pressed.status, 200, pressed.body)
    assert.equal(pressed.json().note, 'Archived 600 tasks.')
    assert.equal(board.renamesOf('progress.md'), 1)
    assert.equal((await undoOf(board, pressed, board.lanCall)).status, 200)
    assert.equal(readFileSync(board.path, 'utf8'), before)
  } finally { await board.close() }
})

test('#2682: a post to the removed two-step archive form writes nothing', { timeout: 40_000 }, async () => {
  const board = await startBoard(`# Progress\n\n## alpha\n${ended('a1110001', 'Alpha one')}\n`)
  try {
    const before = readFileSync(board.path, 'utf8')
    for (const body of [{ kind: 'preview', selector: { kind: 'stopped', project: 'alpha' } }, { kind: 'confirm', token: 'synthetic', preview: {} }]) {
      const answer = await board.call('POST', '/api/tidy-bulk', body)
      assert.equal(answer.status, 404, answer.body)
    }
    assert.equal(readFileSync(board.path, 'utf8'), before)
  } finally { await board.close() }
})
