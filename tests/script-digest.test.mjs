import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { bundleFromDir } from '../scripts/bundle-text.mjs'
import { EN } from '../hooks/strings-en.ts'
import { ZH_TW } from '../hooks/i18n.ts'
import { ZH_CN } from '../hooks/strings-zh-cn.ts'
import { readPrintedLink } from './helpers/printed-link.mjs'

// #2141 rows 31 to 33: a command or a board that cannot read its own script has an empty digest, which never
// counts as the same build. Moved out of tests/same-release-page-reuse.test.mjs for CI time; the fixture is that
// file's (#1831), without the parts these tests do not use.
const BOARD_SCRIPT = bundleFromDir(new URL('..', import.meta.url))
const SAMPLE_BOARD = `# Progress

## sample-api
<!-- auto session=c0ffee12 agent=codex state=working updated=2026-11-26T00:00:00Z -->
### Synthetic work item
- [~] In progress
<!-- /auto session=c0ffee12 -->
`

const servedAt = (run, boardPath) => join(
  process.platform === 'win32' ? join(run, 'agent-board') : run,
  `agent-board-${createHash('sha256').update(boardPath).digest('hex').slice(0, 16)}.json`,
)

const isAlive = pid => {
  if (typeof pid !== 'number' || pid <= 0 || pid === process.pid) return false
  try { process.kill(pid, 0); return true } catch { return false }
}

const requestJson = (url, method, reqPath, headers = {}, body = undefined) => new Promise((resolve, reject) => {
  const { port, searchParams } = new URL(url)
  const req = request({
    host: '127.0.0.1', port, method, path: reqPath,
    headers: { host: `127.0.0.1:${port}`, 'x-board-token': searchParams.get('t'), ...headers },
  }, res => {
    let raw = ''
    res.setEncoding('utf8')
    res.on('data', chunk => { raw += chunk })
    res.on('end', () => {
      try { resolve({ status: res.statusCode ?? 0, json: JSON.parse(raw || '{}') }) }
      catch (err) { reject(err) }
    })
  })
  req.on('error', reject)
  req.setTimeout(5000, () => req.destroy(new Error(`request timed out: ${method} ${reqPath}`)))
  req.end(body)
})

const statusOf = link => new Promise((resolve, reject) => {
  const { port, pathname } = new URL(link)
  const req = request({ host: '127.0.0.1', port, method: 'GET', path: pathname, headers: { host: `127.0.0.1:${port}` } }, res => {
    res.resume()
    res.on('end', () => resolve(res.statusCode ?? 0))
  })
  req.on('error', reject)
  req.setTimeout(5000, () => req.destroy(new Error(`request timed out: GET ${pathname}`)))
  req.end()
})
const createBoardFixture = () => {
  const dir = mkdtempSync(join(tmpdir(), 'board-same-release-'))
  const run = join(dir, 'run')
  mkdirSync(run, { mode: 0o700 })
  if (process.platform === 'win32') mkdirSync(join(run, 'agent-board'))
  const boardPath = join(dir, 'progress.md')
  writeFileSync(boardPath, SAMPLE_BOARD)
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
    LANG: 'en', CLAUDE_PROGRESS_FILE: '', NO_COLOR: '1', XDG_RUNTIME_DIR: run,
    AGENT_BOARD_TEST_PID: String(process.pid),
  }
  const served = servedAt(run, boardPath)
  const writeCopy = (name, prelude, body, mtimeDate, crlf = false) => {
    const file = join(dir, name)
    const header = prelude === null ? '' : `globalThis.AGENT_BOARD = ${JSON.stringify(prelude)}\n`
    const content = crlf ? `${header}${body}`.replace(/\r?\n/g, '\r\n') : `${header}${body}`
    writeFileSync(file, content)
    utimesSync(file, mtimeDate, mtimeDate)
    return file
  }
  const serve = (scriptFile, extra = []) => new Promise((done, fail) => {
    execFile(process.execPath, [scriptFile, '--serve', '--no-open', ...extra], { env, encoding: 'utf8', timeout: 20_000 }, (error, out, err) => {
      if (error) return fail(new Error(`${error.message}\nstdout: ${out}\nstderr: ${err}`))
      done({ stdout: out, stderr: err })
    })
  })
  // Any command of a copy (`--stop`, say), with its exit status and both streams.
  // `more`: variables added to this command's environment only (an SSH session, say).
  const command = (scriptFile, args, more = {}) => new Promise(done => {
    execFile(process.execPath, [scriptFile, ...args], { env: { ...env, ...more }, encoding: 'utf8', timeout: 20_000 }, (error, out, err) => done({ status: error?.code ?? 0, stdout: out, stderr: err }))
  })
  // #1650: the command prints a one-use link and never the page's token. The page a command left
  // running is the one its served record names (the record keeps the token); the printed link must
  // be that page's, and it must open it once.
  const tokens = new Set()
  const WORDINGS = [EN.serveAt, ZH_TW.serveAt, ZH_CN.serveAt]
  // The served record names the page the command left running; its token is one every output must lack.
  const recordOf = () => {
    const record = existsSync(served) ? JSON.parse(readFileSync(served, 'utf8')) : null
    assert.ok(typeof record?.url === 'string', `the running page has a served record: ${JSON.stringify(record)}`)
    const token = new URL(record.url).searchParams.get('t')
    assert.ok(token, record.url)
    tokens.add(token)
    return record
  }
  // Reads the link the command printed, whole and per stream. Redeems nothing.
  const linkOf = result => readPrintedLink(result, { wordings: WORDINGS, secrets: [...tokens] })
  // The printed link must be the recorded page's: same port, the record's server answers there, and
  // the link opens the page once. Redeeming sets the page's loaded time; every command here runs with
  // --no-open, which never reads it.
  const pageOf = async result => {
    const record = recordOf()
    const { link, port } = linkOf(result)
    const page = new URL(record.url)
    assert.equal(port, Number(page.port), `the printed link is for the page the record names: ${link} vs ${record.url}`)
    assert.equal(port, record.port, `the printed link is for the record's port: ${link} vs ${JSON.stringify(record)}`)
    const ping = await requestJson(record.url, 'GET', '/api/ping')
    assert.equal(ping.status, 200, `the record's server answers on the printed port: ${link}`)
    assert.equal(ping.json.path, boardPath, `the page on the printed port serves this board: ${link}`)
    assert.equal(await statusOf(link), 200, `the printed link opens the page: ${link}`)
    assert.equal(await statusOf(link), 403, `the printed link opens it once: ${link}`)
    return record.url
  }
  const pingOf = async url => (await requestJson(url, 'GET', '/api/ping')).json
  const boardPoll = (url, pageId) => requestJson(url, 'GET', '/api/board', { 'x-board-page': pageId, 'x-board-visible': '1' })
  const end = async urls => {
    const record = existsSync(served) ? JSON.parse(readFileSync(served, 'utf8')) : null
    const pid = record?.pid ?? null
    for (const url of new Set([...urls, record?.url].filter(Boolean))) {
      await requestJson(url, 'POST', '/api/close', { 'content-type': 'application/json' }, '{}').catch(() => {})
    }
    for (let tries = 0; existsSync(served) && tries < 50; tries++) await new Promise(done => setTimeout(done, 100))
    for (let tries = 0; isAlive(pid) && tries < 50; tries++) await new Promise(done => setTimeout(done, 100))
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) } catch {}
  }
  return { dir, home, boardPath, served, writeCopy, serve, command, tokens, recordOf, linkOf, pageOf, pingOf, boardPoll, end }
}

// A copy whose script cannot read itself back (a scanner holding it, a permission fault). The read
// in `built` throws, so its digest is empty, in the command and in a board it starts. With `busyMarker`, its board
// refuses to close while that file exists, as a board still sending a reply does.
const unreadableScript = (busyMarker = null) => {
  const read = /const text = (readFileSync\d*)\(script, "utf8"\);/g
  assert.equal((BOARD_SCRIPT.match(read) ?? []).length, 1, 'locates the read of the script in built()')
  let text = BOARD_SCRIPT.replace(read, () => 'const text = (() => { throw Object.assign(new Error("synthetic unreadable script"), { code: "EACCES" }) })();')
  if (busyMarker !== null) {
    const busy = 'const isBusySending = () => '
    assert.equal(text.split(busy).length - 1, 1, 'locates isBusySending')
    text = text.replace(busy, () => `${busy}process.getBuiltinModule("node:fs").existsSync(${JSON.stringify(busyMarker)}) || `)
  }
  return text
}

test('an unreadable script digest never counts as the same build', { timeout: 60_000 }, async () => {
  const board = createBoardFixture()
  const urls = []
  try {
    const when = new Date('2026-11-26T07:00:00Z')
    const readable = board.writeCopy('digest-readable.mjs', { path: board.boardPath, lang: 'en' }, BOARD_SCRIPT, when)
    const blind = board.writeCopy('digest-blind.mjs', { path: board.boardPath, lang: 'en' }, unreadableScript(), when)
    // The running board read its digest; the command cannot read its own. A copy of another build would look the
    // same, so the board is not asked to close: it is used, and the command says it was kept and why.
    const first = await board.pageOf(await board.serve(readable, ['--quiet-board']))
    urls.push(first)
    const firstPid = board.recordOf().pid
    const keptFirst = await board.serve(blind, ['--quiet-board'])
    assert.equal(await board.pageOf(keptFirst), first, 'the running board is used')
    assert.equal(board.recordOf().pid, firstPid, 'the running board was not asked to close')
    assert.ok(keptFirst.stdout.includes(EN.serveKeptUnreadable), keptFirst.stdout)
    assert.ok(!keptFirst.stdout.includes(EN.serveKept), `kept for an unreadable script, not for a reply: ${keptFirst.stdout}`)
    assert.equal((await board.command(readable, ['--stop'])).stdout.trim(), EN.serveStopped)
    // Neither could read its digest: two empty digests are not the same build either.
    const second = await board.pageOf(await board.serve(blind, ['--quiet-board']))
    urls.push(second)
    assert.equal((await board.pingOf(second)).built, '')
    const secondPid = board.recordOf().pid
    const keptSecond = await board.serve(blind, ['--quiet-board'])
    assert.equal(await board.pageOf(keptSecond), second, 'the running board is used')
    assert.equal(board.recordOf().pid, secondPid, 'the running board was not asked to close')
    assert.ok(keptSecond.stdout.includes(EN.serveKeptUnreadable), keptSecond.stdout)
  } finally {
    await board.end(urls)
  }
})

test('a board that could not read its own digest is replaced like any other build', { timeout: 60_000 }, async () => {
  const board = createBoardFixture()
  const urls = []
  const busy = join(board.dir, 'synthetic-sending')
  try {
    const when = new Date('2026-11-26T08:00:00Z')
    const readable = board.writeCopy('built-readable.mjs', { path: board.boardPath, lang: 'en' }, BOARD_SCRIPT, when)
    const blind = board.writeCopy('built-blind.mjs', { path: board.boardPath, lang: 'en' }, unreadableScript(busy), when)
    // A board that could not read itself reports an empty digest; a command that reads its own replaces it.
    const first = await board.pageOf(await board.serve(blind, ['--quiet-board']))
    urls.push(first)
    assert.equal((await board.pingOf(first)).built, '')
    const second = await board.pageOf(await board.serve(readable, ['--quiet-board']))
    urls.push(second)
    assert.notEqual(second, first, 'the board with an empty digest is replaced')
    assert.match((await board.pingOf(second)).built, /^[0-9a-f]{64}$/)
    assert.equal((await board.command(readable, ['--stop'])).stdout.trim(), EN.serveStopped)
    // One still sending a reply refuses to close: it is kept, as today, and the command says so.
    const third = await board.pageOf(await board.serve(blind, ['--quiet-board']))
    urls.push(third)
    const thirdPid = board.recordOf().pid
    writeFileSync(busy, '')
    const kept = await board.serve(readable, ['--quiet-board'])
    assert.equal(await board.pageOf(kept), third, 'the board still sending is used')
    assert.equal(board.recordOf().pid, thirdPid, 'the board still sending stays')
    assert.ok(kept.stdout.includes(EN.serveKept), kept.stdout)
  } finally {
    rmSync(busy, { force: true })
    await board.end(urls)
  }
})

test('an empty board digest is kept by a command that cannot read its own and replaced by one that can', { timeout: 60_000 }, async () => {
  const board = createBoardFixture()
  const urls = []
  try {
    const when = new Date('2026-11-26T10:00:00Z')
    const readable = board.writeCopy('empty-readable.mjs', { path: board.boardPath, lang: 'en' }, BOARD_SCRIPT, when)
    const blind = board.writeCopy('empty-blind.mjs', { path: board.boardPath, lang: 'en' }, unreadableScript(), when)
    const first = await board.pageOf(await board.serve(blind, ['--quiet-board']))
    urls.push(first)
    assert.equal((await board.pingOf(first)).built, '')
    const firstPid = board.recordOf().pid
    // Two empty digests are no match, yet the command that cannot read its own keeps the board and says why.
    const kept = await board.serve(blind, ['--quiet-board'])
    assert.equal(await board.pageOf(kept), first)
    assert.equal(board.recordOf().pid, firstPid)
    assert.ok(kept.stdout.includes(EN.serveKeptUnreadable), kept.stdout)
    // A command that reads its own digest replaces the board, as one of another build.
    const second = await board.pageOf(await board.serve(readable, ['--quiet-board']))
    urls.push(second)
    assert.notEqual(second, first)
    assert.match((await board.pingOf(second)).built, /^[0-9a-f]{64}$/)
  } finally {
    await board.end(urls)
  }
})

test('a plain run that cannot read its own script says it kept the board, with a page open and over SSH', { timeout: 60_000 }, async () => {
  const board = createBoardFixture()
  const urls = []
  try {
    const when = new Date('2026-11-26T11:00:00Z')
    const readable = board.writeCopy('plain-readable.mjs', { path: board.boardPath, lang: 'en' }, BOARD_SCRIPT, when)
    const blind = board.writeCopy('plain-blind.mjs', { path: board.boardPath, lang: 'en' }, unreadableScript(), when)
    const url = await board.pageOf(await board.serve(readable, ['--quiet-board']))
    urls.push(url)
    const pid = board.recordOf().pid
    // A page of the board asked just now, so the plain run counts it as open and opens no window.
    assert.equal((await board.boardPoll(url, 'tab-open')).status, 200)
    const plain = await board.command(blind, [])
    assert.equal(plain.status, 0, plain.stderr)
    assert.equal(board.recordOf().pid, pid, 'the running board was not asked to close')
    const lines = plain.stdout.trim().split(/\r?\n/)
    assert.ok(lines.includes(EN.serveKeptUnreadable), plain.stdout)
    assert.notEqual(lines.at(-1), EN.serveKeptUnreadable, 'the link stays the last line')
    // Over SSH the run opens nothing and prints how to forward the port, then the link: it says kept there too.
    const ssh = await board.command(blind, [], { SSH_CONNECTION: '203.0.113.10 50000 203.0.113.20 22' })
    assert.equal(ssh.status, 0, ssh.stderr)
    assert.equal(board.recordOf().pid, pid, 'the running board was not asked to close')
    assert.ok(ssh.stdout.trim().split(/\r?\n/).includes(EN.serveKeptUnreadable), ssh.stdout)
  } finally {
    await board.end(urls)
  }
})

test('stop still stops the board when the script digest cannot be read', { timeout: 60_000 }, async () => {
  const board = createBoardFixture()
  const urls = []
  try {
    const when = new Date('2026-11-26T09:00:00Z')
    const readable = board.writeCopy('stop-readable.mjs', { path: board.boardPath, lang: 'en' }, BOARD_SCRIPT, when)
    const blind = board.writeCopy('stop-blind.mjs', { path: board.boardPath, lang: 'en' }, unreadableScript(), when)
    const url = await board.pageOf(await board.serve(readable, ['--quiet-board']))
    urls.push(url)
    const stopped = await board.command(blind, ['--stop'])
    assert.equal(stopped.status, 0, stopped.stderr)
    assert.equal(stopped.stdout.trim(), EN.serveStopped)
    assert.equal(existsSync(board.served), false, 'the board that stopped took its address file with it')
    // The address file goes whenever the board agrees to close, so the board itself is asked: it no longer answers.
    // Only a refused connection counts as gone: an answer that is not JSON or a request that times out is a board still
    // there (#2236 review). The tries are a bound on a board that never goes, not a wait the result depends on.
    let isGone = false
    for (let tries = 0; tries < 100 && !isGone; tries++) {
      isGone = await requestJson(url, 'GET', '/api/ping').then(() => false, error => error?.code === 'ECONNREFUSED')
      if (!isGone) await new Promise(done => setTimeout(done, 100))
    }
    assert.ok(isGone, `the board at ${url} still answers`)
  } finally {
    await board.end(urls)
  }
})
