import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
