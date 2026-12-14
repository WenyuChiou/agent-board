import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { BOARD_SCRIPT } from '../hooks/board-script.ts'

registerHooks({ resolve(specifier, context, next) {
  try { return next(specifier, context) } catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND' || !specifier.startsWith('.')) throw error
    return next(`${specifier}.ts`, context)
  }
} })

const { scanBlocks, takeManualDone, linesOf } = await import('../hooks/blocks.ts')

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

// The page's Done icon sends the rows it shows (key and fingerprint); the board archives those and no others.
const startBoard = async initial => {
  const dir = mkdtempSync(join(tmpdir(), 'board-scope-'))
  const run = join(dir, 'run')
  mkdirSync(run, { mode: 0o700 })
  const path = join(dir, 'progress.md')
  writeFileSync(path, initial)
  const script = join(dir, 'agent-board.mjs')
  writeFileSync(script, `globalThis.AGENT_BOARD = ${JSON.stringify({ path, lang: 'en' })}\nDate.now = () => ${NOW}\n${BOARD_SCRIPT}`)
  const child = spawn(process.execPath, [script, '--serve-child'], {
    env: { ...process.env, CLAUDE_PROGRESS_FILE: '', HOME: dir, USERPROFILE: dir, TEMP: dir, TMP: dir, APPDATA: dir, LOCALAPPDATA: dir, NO_COLOR: '1', AGENT_BOARD_TEST_PID: String(process.pid), XDG_RUNTIME_DIR: run },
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
  const call = (method, target, body) => new Promise((resolve, reject) => {
    const headers = { host: `127.0.0.1:${port}`, 'x-board-token': token, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }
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
  return { dir, path, call, rowOf, close }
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

test('#2499: a bulk archive that crosses the 1 MB archive part boundary still offers Undo and puts both files back', { timeout: 60_000 }, async () => {
  const board = await startBoard(`# Progress\n\n## alpha\n${ended('a1110001', 'Part one')}\n${ended('a1110002', 'Part two')}\n`)
  const month = join(board.dir, 'progress-archive-2026-12.md')
  try {
    writeFileSync(month, `# Archive\n\n${'x'.repeat(1024 * 1024 - 20)}`)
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
