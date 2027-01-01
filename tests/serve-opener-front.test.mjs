import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { BOARD_SCRIPT } from '../hooks/board-script.ts'
import { EN } from '../hooks/strings-en.ts'
import { liveBoardPage } from '../hooks/live-page.ts'
import { readPrintedLink } from './helpers/printed-link.mjs'
import { isolatedEnv, needs, pause, runAsking, runWatched, standInBoard, stopAsking } from './helpers/serve-opener-kit.mjs'

// The launch tests of #2141's case table, rows 1 to 12 (what counts as an open page, bringing its window forward, the first
// terminal line, a launch under way), apart from tests/serve-opener.test.mjs so each file keeps its own CI time budget.

// The server module uses the host's extensionless imports; resolve only those local paths, as
// tests/approvals.test.mjs does.
registerHooks({ resolve(specifier, context, next) {
  try { return next(specifier, context) } catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND' || !specifier.startsWith('.')) throw error
    return next(`${specifier}.ts`, context)
  }
} })
const { startServer } = await import('../scripts/board-serve.ts')
const { parseProgress } = await import('../hooks/parse.ts')
const { buildView } = await import('../hooks/view.ts')

// #2141, case table rows 1 to 12: what counts as an open page, bringing its window forward
// (Windows only, PM ruling (c)), the first terminal line, and a launch under way.
//
// Seams these tests need:
// - EN.boardPageOpening, `Opening Agent Board...`: the first stdout line, only when stdout is a
//   terminal and a window may open here, written before the board is started or reached.
// - /api/ping reports pageHeardAgo: how long ago any page, in sight or not, last loaded or asked.
//   A page counts as open when that is under 150 s (PAGE_STALE_MS); in a test process
//   AGENT_BOARD_PAGE_OPEN_MS shortens that limit, as it already shortens the 10 s one.
// - POST /api/front (the script's token, no Origin) answers { mark } and hands the local pages
//   `front: mark` with the board for a few seconds; the page puts it into its title.
// - On Windows only, the run hands that mark to a PowerShell run (frontWindowScript(mark, waitMs)
//   in hooks/board-dock.ts) that finds the window whose title holds it. In a test process
//   AGENT_BOARD_TEST_FRONT names a Node script that stands in for PowerShell, with the mark as its
//   one argument, and AGENT_BOARD_FRONT_MS shortens the limit after which it is stopped. Without
//   it a test process brings nothing forward, so no test reaches a real window.
// - /api/open with `skipIfLaunching: true` (what the command sends) starts no launcher while one is
//   under way: its request unanswered, or its result 'started' or 'unknown' and its link not
//   loaded, for up to OPENING_MS (30 s; ServeOptions.openingMs in a test).

// Stands in for the PowerShell run that brings a window forward. 'found' exits 0 (a window came
// forward), 'none' exits 1 (no window holds the mark), 'hang' runs until it is stopped. 'asks'
// waits for the mark the way the real lookup waits for the title: it asks the board as the page
// FRONT_PAGE names ({ address, id }) would on its next request, for up to 3 s, and exits 0 once
// that answer carries the mark. Each run leaves the mark it was given, and for 'asks' whether the
// page got it, in the log.
const frontStandIn = (root, mode = 'found', name = 'front') => {
  const log = join(root, `${name}.jsonl`)
  const script = join(root, `${name}-stand-in.mjs`)
  const seen = mode !== 'asks' ? 'const seen = null'
    : `const page = JSON.parse(process.env.FRONT_PAGE)
const at = new URL(page.address)
let seen = false
for (let tries = 0; tries < 30 && !seen; tries++) {
  const res = await fetch(new URL('/api/board', at.origin), { headers: { 'x-board-token': at.searchParams.get('t'), 'x-board-page': page.id, 'x-board-visible': '0' } })
  seen = res.status === 200 && (await res.json()).front === process.argv[2]
  if (!seen) await new Promise(done => setTimeout(done, 100))
}`
  const end = mode === 'hang' ? 'setTimeout(() => process.exit(0), 20000)' : `process.exit(${mode === 'found' || mode === 'asks' ? 'seen === false ? 1 : 0' : 1})`
  writeFileSync(script, `import { appendFileSync } from 'node:fs'\n${seen}\nappendFileSync(${JSON.stringify(log)}, JSON.stringify({ mark: process.argv[2] ?? null, seen }) + '\\n')\n${end}\n`)
  const records = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [])
  return { env: { AGENT_BOARD_TEST_FRONT: script }, marks: () => records().map(one => one.mark), records }
}

// The board's own address, with its script token, from the address file in the test's home.
const addressOf = root => {
  const folder = join(root, 'home', '.cache', 'agent-board')
  for (const name of existsSync(folder) ? readdirSync(folder) : []) {
    if (!name.endsWith('.json')) continue
    try {
      const url = JSON.parse(readFileSync(join(folder, name), 'utf8')).url
      if (typeof url === 'string' && url.includes('?t=')) return url
    } catch {}
  }
  assert.fail(`no board address in ${folder}`)
}

// `--import` arguments that make the command's stdout a terminal. With `order`, the command also
// logs its first writes, requests and child processes, in order, to ORDER_LOG (the board's own
// process logs nothing).
const ttyPreload = (root, { order = false } = {}) => {
  const preload = join(root, order ? 'tty-order.mjs' : 'tty.mjs')
  const logOrder = order
    ? `import childProcess from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
const note = what => appendFileSync(process.env.ORDER_LOG, what + '\\n')
const write = process.stdout.write.bind(process.stdout)
process.stdout.write = (chunk, ...rest) => { note('stdout ' + JSON.stringify(String(chunk))); return write(chunk, ...rest) }
const realFetch = globalThis.fetch
globalThis.fetch = (input, ...rest) => { note('fetch ' + new URL(String(input?.url ?? input)).pathname); return realFetch(input, ...rest) }
for (const name of ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'fork']) {
  const real = childProcess[name]
  childProcess[name] = (...args) => { note('spawn ' + name); return real(...args) }
}
syncBuiltinESMExports()
`
    : ''
  writeFileSync(preload, `if (!process.argv.includes('--serve-child')) {\nObject.defineProperty(process.stdout, 'isTTY', { value: true })\n}\n${logOrder ? `if (!process.argv.includes('--serve-child')) await import(${JSON.stringify(pathToFileURL(join(root, 'order-hooks.mjs')).href)})\n` : ''}`)
  if (order) writeFileSync(join(root, 'order-hooks.mjs'), logOrder)
  return ['--import', pathToFileURL(preload).href]
}

// A stand-in page of a board: it asks for the board as the real page does, naming itself
// (x-board-page) and saying whether it is in sight (x-board-visible), with the board's token. It
// loads no page, so the board's page-load time plays no part: the page counts as open only by
// what it asks. `hold` leaves one request waiting on the board, as a page that has the board does
// (#359), and asks again after each answer.
const pageOn = async (address, id) => {
  const origin = new URL(address).origin
  const session = new URL(address).searchParams.get('t')
  const headers = isVisible => ({ 'x-board-token': session, 'x-board-page': id, 'x-board-visible': isVisible ? '1' : '0' })
  const ask = async isVisible => {
    const res = await fetch(new URL('/api/board', origin), { headers: headers(isVisible) })
    const body = res.status === 200 ? await res.json() : null
    if (body === null) await res.arrayBuffer().catch(() => undefined)
    return { status: res.status, etag: res.headers.get('etag'), body }
  }
  // Like the real page, it asks again after each answer, and keeps the marks it was handed.
  // It measures with performance.now(): a test that runs beside it moves Date.now.
  const hold = async isVisible => {
    const first = await ask(isVisible)
    assert.equal(first.status, 200, 'the page has the board')
    let etag = first.etag
    const fronts = []
    let isStopped = false
    let abort = null
    let sentAt = 0
    let isWaiting = false
    const loop = (async () => {
      while (!isStopped) {
        abort = new AbortController()
        sentAt = performance.now()
        isWaiting = true
        try {
          const res = await fetch(new URL('/api/board', origin), { headers: { ...headers(isVisible), 'if-none-match': etag, 'x-board-wait': '1' }, signal: abort.signal })
          isWaiting = false
          if (res.status === 200) {
            const body = await res.json()
            etag = res.headers.get('etag') ?? etag
            if (typeof body.front === 'string') fronts.push(body.front)
          } else await res.arrayBuffer().catch(() => undefined)
        } catch {
          return
        }
        await pause(20)
      }
    })()
    // Ready once a request has waited on the board a moment: a run made now finds the page asking.
    for (let tries = 0; tries < 200 && !(isWaiting && performance.now() - sentAt >= 300); tries++) await pause(25)
    assert.ok(isWaiting, 'the page waits on the board')
    return { fronts, stop: async () => { isStopped = true; abort?.abort(); await loop } }
  }
  return { ask, hold, session }
}

// On Windows, the run handed the board's mark to the stand-in (once per run so far, `count`), and
// the page that waits on the board heard that same mark with its board: the window found is that
// page's. Elsewhere nothing is brought forward (PM ruling (c)) and the page's request still waits.
const expectFront = async (held, front, count) => {
  if (process.platform !== 'win32') {
    await pause(200)
    await held.stop()
    assert.deepEqual(front.marks(), [], 'only Windows brings a window forward')
    assert.deepEqual(held.fronts, [], 'no page was handed a mark')
    return
  }
  const marks = front.marks()
  assert.equal(marks.length, count, `the run brought the window forward once: ${marks}`)
  assert.match(marks.at(-1) ?? '', /^[0-9a-f]{12}$/)
  for (let tries = 0; tries < 100 && !held.fronts.includes(marks.at(-1)); tries++) await pause(50)
  await held.stop()
  assert.ok(held.fronts.includes(marks.at(-1)), `the page that waits on the board heard the mark its window is found by: ${held.fronts}`)
}

// A board started with no window (`--no-open`), and a stand-in page of it.
const boardWithPage = async (root, env, id, mode = 'opens', kit = {}) => {
  const board = standInBoard(root, mode, kit)
  const started = await runAsking(board.script, ['--html', '--no-open'], env)
  assert.equal(started.status, 0, started.stderr)
  const address = addressOf(root)
  return { board, page: await pageOn(address, id), address }
}

// Each test below has its own folder, home and board, and none blocks this process, so they run
// side by side (CI's per-file time budget).
describe('#2141 rows 1 to 12: what counts as open, bringing it forward, the first line, a launch under way', { concurrency: 3 }, () => {
test('--no-open prints the address without starting an opener and keeps stderr clean', async () => {
  const root = mkdtempSync(join(tmpdir(), 'board-no-open-'))
  const front = frontStandIn(root)
  // A home of the test's own, and a terminal: none of these runs says `Opening`, even where it could.
  const env = isolatedEnv(root, front.env)
  const asTerminal = ttyPreload(root)
  try {
    const progress = join(root, 'progress.md')
    const script = join(root, 'agent-board.mjs')
    writeFileSync(progress, '# Progress\n## Demo\n### Synthetic task\n- [ ] Task 1\n')

    // If opener were called, it would throw
    const opening = BOARD_SCRIPT.indexOf('var openInBrowser =')
    const opened = BOARD_SCRIPT.indexOf('var isRegularFile =', opening)
    assert.ok(opening > 0 && opened > opening, 'locates openInBrowser')
    const mockedScript = `${BOARD_SCRIPT.slice(0, opening)}var openInBrowser = () => { throw new Error('SHOULD_NOT_BE_CALLED') }\n${BOARD_SCRIPT.slice(opened)}`
    writeFileSync(script, `globalThis.AGENT_BOARD = ${JSON.stringify({ path: progress, lang: 'en' })}\n${mockedScript}`)
    const runAs = (flags, extra = {}) => runAsking(script, flags, { ...env, ...extra }, asTerminal)

    // 1. In openPage (--html --no-open)
    const resultHtml = await runAs(['--html', '--no-open'])
    assert.equal(resultHtml.status, 0, resultHtml.stderr)
    assert.equal(resultHtml.stderr, '')
    const { link } = readPrintedLink(resultHtml, { wordings: [EN.boardPageLink] })
    assert.equal(resultHtml.stdout.trim(), link)

    // A page that counts as open is not brought forward either (#2141).
    const page = await pageOn(addressOf(root), 'page-no-open')
    const held = await page.hold(false)
    const again = await runAsking(script, ['--html', '--no-open'], env, asTerminal)
    await held.stop()
    assert.equal(again.status, 0, again.stderr)
    assert.equal(again.stderr, '')
    assert.equal(again.stdout.trim(), readPrintedLink(again, { wordings: [EN.boardPageLink] }).link)

    // 2. In --serve (--serve --no-open)
    const resultServe = await runAs(['--serve', '--no-open'])
    assert.equal(resultServe.status, 0, resultServe.stderr)
    assert.equal(resultServe.stderr, '')
    const parsed = liveBoardPage(resultServe.stdout, EN)
    assert.ok(parsed)

    // 3. Over SSH no window opens here, so nothing says `Opening` and nothing is brought forward.
    const overSsh = await runAs(['--html'], { SSH_CONNECTION: '192.0.2.10 50000 192.0.2.20 22' })
    assert.equal(overSsh.status, 0, overSsh.stderr)
    assert.doesNotMatch(overSsh.stdout, /Opening Agent Board/)

    // 4. The modes that open nothing.
    for (const flags of [['--status'], ['--json'], ['--print'], ['--stop']]) {
      const result = await runAs(flags)
      assert.equal(result.status, 0, `${flags[0]}: ${result.stderr}`)
      assert.doesNotMatch(result.stdout, /Opening Agent Board/, flags[0])
    }
    for (const result of [resultHtml, again, resultServe, overSsh]) assert.doesNotMatch(result.stdout, /Opening Agent Board/)
    assert.deepEqual(front.marks(), [], 'no window was brought forward')
  } finally {
    await stopAsking(root, join(root, 'agent-board.mjs'), env)
  }
})

test('the first terminal line comes within 300 ms', async () => {
  // Order, not a clock (the issue's 300 ms is measured on the kit, not asserted on a runner): the
  // first thing the command writes is the line, before it sends a request to any board or starts
  // any process, the board's included. On main the first line is the last one.
  // Each mode in a folder and home of its own, both at once; each starts its own board.
  await Promise.all(['--html', '--serve'].map(async mode => {
    const root = mkdtempSync(join(tmpdir(), 'board-first-line-'))
    const order = join(root, 'order.log')
    const env = isolatedEnv(root, { ORDER_LOG: order })
    const board = standInBoard(root, 'opens')
    const asTerminal = ttyPreload(root, { order: true })
    try {
      const result = await runAsking(board.script, [mode], env, asTerminal)
      assert.equal(result.status, 0, `${mode}: ${result.stderr}`)
      assert.equal(result.stdout.split('\n')[0], EN.boardPageOpening, `${mode} stdout:\n${result.stdout}`)
      assert.ok(result.stdout.includes(EN.boardPageWindowOpened), `${mode}: the window opened:\n${result.stdout}`)
      const events = readFileSync(order, 'utf8').trim().split('\n')
      const said = events.findIndex(one => one.startsWith('stdout '))
      assert.equal(events[said], `stdout ${JSON.stringify(`${EN.boardPageOpening}\n`)}`, `${mode}: ${events.join('\n')}`)
      const reached = events.findIndex(one => one.startsWith('fetch ') || one.startsWith('spawn '))
      assert.ok(reached > said, `${mode}: the line comes before the board is started or reached:\n${events.join('\n')}`)
      assert.deepEqual(board.launches().map(one => one.who), ['board'], `${mode}: one launch`)
    } finally {
      await stopAsking(root, board.script, env)
    }
  }))
})

test('a refused start still says Opening first and launches nothing', async () => {
  const root = mkdtempSync(join(tmpdir(), 'board-first-line-refused-'))
  const front = frontStandIn(root)
  const env = isolatedEnv(root, front.env)
  const board = standInBoard(root, 'opens')
  try {
    const result = await runAsking(board.script, ['--html', '--port', 'notaport'], env, ttyPreload(root))
    assert.equal(result.status, 1, result.stderr)
    assert.deepEqual(result.stdout.split('\n').filter(Boolean), [EN.boardPageOpening, EN.serveFailed(EN.serveInvalidPort('notaport'))])
    assert.deepEqual(board.launches(), [])
    assert.deepEqual(front.marks(), [])
  } finally {
    await stopAsking(root, board.script, env)
  }
})

test('a second run with the page minimized opens no window', async () => {
  const root = mkdtempSync(join(tmpdir(), 'board-page-minimized-'))
  const front = frontStandIn(root)
  const env = isolatedEnv(root, front.env)
  const { board, page } = await boardWithPage(root, env, 'page-minimized')
  try {
    // The second and the third run.
    for (const count of [1, 2]) {
      const held = await page.hold(false)
      const result = await runAsking(board.script, ['--html'], env)
      assert.equal(result.status, 0, result.stderr)
      const { link } = readPrintedLink(result, { wordings: [EN.boardPageAlreadyOpenLink] })
      assert.equal(result.stdout.trim(), EN.boardPageAlreadyOpenLink(link))
      await expectFront(held, front, count)
    }
    assert.deepEqual(board.launches(), [], 'no window was started')
  } finally {
    await stopAsking(root, board.script, env)
  }
})

test('a second run with the page in sight opens no window and brings it forward', async () => {
  // On macOS and Linux the result is main's (no window, the already-open link); the bringing
  // forward is Windows only.
  const root = mkdtempSync(join(tmpdir(), 'board-page-in-sight-'))
  const front = frontStandIn(root)
  const env = isolatedEnv(root, front.env)
  const { board, page } = await boardWithPage(root, env, 'page-in-sight')
  try {
    const held = await page.hold(true)
    const result = await runAsking(board.script, ['--html'], env)
    assert.equal(result.status, 0, result.stderr)
    const { link } = readPrintedLink(result, { wordings: [EN.boardPageAlreadyOpenLink] })
    assert.equal(result.stdout.trim(), EN.boardPageAlreadyOpenLink(link))
    await expectFront(held, front, 1)
    assert.deepEqual(board.launches(), [], 'no window was started')
  } finally {
    await stopAsking(root, board.script, env)
  }
})

test('a page that stopped asking 150 s ago no longer counts as open', async () => {
  const root = mkdtempSync(join(tmpdir(), 'board-page-stale-'))
  const front = frontStandIn(root)
  // 1 s stands for 150 s. Waits below are lower bounds only.
  const env = isolatedEnv(root, { ...front.env, AGENT_BOARD_PAGE_OPEN_MS: '1000' })
  const { board, page } = await boardWithPage(root, env, 'page-stale')
  try {
    // While the hidden page asks, it counts as open.
    const held = await page.hold(false)
    const asking = await runAsking(board.script, ['--html'], env)
    await held.stop()
    assert.equal(asking.status, 0, asking.stderr)
    readPrintedLink(asking, { wordings: [EN.boardPageAlreadyOpenLink] })
    assert.deepEqual(board.launches(), [])
    // Silent for longer than the limit, and it never said it left: no longer open.
    await pause(1500)
    const silent = await runAsking(board.script, ['--html'], env)
    assert.equal(silent.status, 0, silent.stderr)
    assert.equal(silent.stdout.trim(), EN.boardPageWindowOpened)
    assert.deepEqual(board.launches().map(one => one.who), ['board'], 'one launch')
  } finally {
    await stopAsking(root, board.script, env)
  }
})

test('a board from before #2141 keeps its 10 second rule: only a page in sight within it counts as open', async () => {
  // The board answers pageAgo and no pageHeardAgo, and has one-use links but no /api/front.
  const root = mkdtempSync(join(tmpdir(), 'board-before-2141-'))
  const front = frontStandIn(root)
  // 1 s stands for 10 s. Waits below are lower bounds only.
  const env = isolatedEnv(root, { ...front.env, AGENT_BOARD_PAGE_OPEN_MS: '1000' })
  const { board, page } = await boardWithPage(root, env, 'page-before-2141', 'opens', { isBefore2141: true })
  try {
    // A hidden page that still asks is not open on that board, whose rule counts only a page in sight: one window.
    const hidden = await page.hold(false)
    const unseen = await runAsking(board.script, ['--html'], env)
    await hidden.stop()
    assert.equal(unseen.status, 0, unseen.stderr)
    assert.equal(unseen.stdout.trim(), EN.boardPageWindowOpened)
    assert.deepEqual(board.launches().map(one => one.who), ['board'], 'one launch for the hidden page')
    // Inside the limit: a page in sight counts as open; no window, the already-open link, nothing brought forward.
    const inSight = await page.hold(true)
    const open = await runAsking(board.script, ['--html'], env)
    await inSight.stop()
    assert.equal(open.status, 0, open.stderr)
    const { link } = readPrintedLink(open, { wordings: [EN.boardPageAlreadyOpenLink] })
    assert.equal(open.stdout.trim(), EN.boardPageAlreadyOpenLink(link))
    assert.deepEqual(board.launches().map(one => one.who), ['board'], 'no window for the page in sight')
    assert.deepEqual(front.marks(), [], 'that board hands no mark')
    // Past the limit: the same page, silent since, no longer counts; the board opens a window again.
    await pause(1500)
    const past = await runAsking(board.script, ['--html'], env)
    assert.equal(past.status, 0, past.stderr)
    assert.equal(past.stdout.trim(), EN.boardPageWindowOpened)
    assert.deepEqual(board.launches().map(one => one.who), ['board', 'board'], 'a second launch past the limit')
  } finally {
    await stopAsking(root, board.script, env)
  }
})

test('a page that cannot be brought forward gets a link, not a second window', async () => {
  const frontWindowScript = needs('frontWindowScript')
  const watchStartLaunch = needs('watchStartLaunch')
  // The PowerShell run looks for the board's mark in a window's title, never for the words
  // `Agent Board`, which every board's window has.
  const mark = Math.random().toString(16).slice(2, 14).padEnd(12, '0')
  const script = frontWindowScript(mark, 300)
  assert.ok(script.includes(mark), 'the script looks for the mark')
  assert.doesNotMatch(script, /Agent Board/)
  // The real script, with a mark no window has: it finds none and says so. Nothing comes forward.
  // It runs while the runs below are made, and is checked at the end.
  const realRun = process.platform === 'win32' ? runWatched(script, watchStartLaunch) : null

  const root = mkdtempSync(join(tmpdir(), 'board-front-fails-'))
  const env = isolatedEnv(root)
  const { board, page } = await boardWithPage(root, env, 'page-not-forward')
  try {
    // No window holds the mark; the stand-in hangs past its limit (cut to 1 s); the stand-in
    // cannot run at all. A stand-in stopped at its limit may not have logged its mark yet, so only
    // the one that exits by itself is counted.
    const hang = frontStandIn(root, 'hang', 'front-hang')
    const fronts = {
      none: frontStandIn(root, 'none', 'front-none'),
      hang: { marks: hang.marks, env: { ...hang.env, AGENT_BOARD_FRONT_MS: '1000' } },
      missing: { env: { AGENT_BOARD_TEST_FRONT: join(root, 'no-such-stand-in.mjs') }, marks: () => [] },
    }
    // The three runs at once, while the hidden page asks.
    const held = await page.hold(false)
    const results = await Promise.all(Object.values(fronts).map(front => runAsking(board.script, ['--html'], { ...env, ...front.env })))
    await held.stop()
    for (const [index, [mode, front]] of Object.entries(fronts).entries()) {
      const result = results[index]
      assert.equal(result.status, 0, `${mode}: ${result.stderr}`)
      const { link } = readPrintedLink(result, { wordings: [EN.boardPageAlreadyOpenLink] })
      assert.equal(result.stdout.trim(), EN.boardPageAlreadyOpenLink(link), mode)
      assert.deepEqual(board.launches(), [], `${mode}: no window was started`)
      if (mode === 'none') assert.equal(front.marks().length, process.platform === 'win32' ? 1 : 0, mode)
      else assert.ok(front.marks().length <= (process.platform === 'win32' ? 1 : 0), mode)
    }
    if (realRun !== null) {
      const run = await realRun
      assert.equal(run.result, 'failed', `no window holds the mark: ${run.out}${run.err}`)
      // Exit 1 with nothing on stderr is the script's own "no window holds the mark"; a script that broke (a bad
      // P/Invoke name, a parse error) also exits 1, but PowerShell writes its error to stderr.
      assert.equal(run.err.trim(), '', `the real lookup ran clean: ${run.err}`)
    }
  } finally {
    await stopAsking(root, board.script, env)
  }
})

test('a run brings forward its own board\'s window, not another board\'s', async () => {
  // Two boards, each with its own progress file and a hidden page that waits on it.
  const roots = [mkdtempSync(join(tmpdir(), 'board-front-own-1-')), mkdtempSync(join(tmpdir(), 'board-front-own-2-'))]
  const front = frontStandIn(roots[0])
  const envs = roots.map(root => isolatedEnv(root, front.env))
  const boards = []
  try {
    boards.push(...await Promise.all(roots.map((root, index) => boardWithPage(root, envs[index], `page-board-${index + 1}`))))
    const helds = await Promise.all(boards.map(one => one.page.hold(false)))
    const result = await runAsking(boards[0].board.script, ['--html'], envs[0])
    assert.equal(result.status, 0, result.stderr)
    readPrintedLink(result, { wordings: [EN.boardPageAlreadyOpenLink] })
    await expectFront(helds[0], front, 1)
    // The other board's page heard no mark, and its board holds none.
    await pause(1000)
    await helds[1].stop()
    assert.deepEqual(helds[1].fronts, [], 'the other board\'s page was handed no mark')
    const other = await boards[1].page.ask(false)
    assert.equal(other.status, 200)
    assert.equal(other.body.front, undefined, 'the other board was asked for nothing')
    for (const one of boards) assert.deepEqual(one.board.launches(), [], 'no window was started')
  } finally {
    await Promise.all(roots.map((root, index) => stopAsking(root, join(root, 'agent-board.mjs'), envs[index])))
  }
})

test('a second run during a launch starts no second window', async t => {
  // In the board: while a launch is under way, the command's request starts no second launcher.
  const root = mkdtempSync(join(tmpdir(), 'board-launch-under-way-'))
  const progress = join(root, 'progress.md')
  writeFileSync(progress, '# Progress\n## Demo\n### Synthetic task\n- [ ] Task 1\n')
  const folder = join(root, 'runtime')
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  const messages = join(root, 'messages')
  mkdirSync(messages)
  const opened = []
  const answers = []
  let stopped
  const isStopped = new Promise(done => { stopped = done })
  let call = null
  try {
    const address = await new Promise((resolve, reject) => {
      startServer({
        port: 0, messagesDirectory: messages, routes: [], s: EN, ping: {}, addressFile: join(folder, 'board.json'),
        view: () => buildView(parseProgress(readFileSync(progress, 'utf8')), [], null, Date.now(), 0, {}, EN),
        pending: () => [], act: () => '', tidy: () => '', clean: () => '', sweep: () => {}, sweepMs: 60_000,
        paste: () => ({ isAdded: false, note: '' }), failure: () => null, idleMs: 0,
        openRedeemMs: 20, openingMs: 60_000,
        // The browser stand-in: each launcher's result is the next the test gives, and the window
        // never loads its link.
        open: url => { opened.push(url); return new Promise(done => answers.push(done)) },
        onReady: url => { resolve(url); return true },
        onListenError: reject,
        onStop: () => { stopped(); reject(new Error('stopped before ready')) },
      })
    })
    const origin = `http://127.0.0.1:${new URL(address).port}`
    const token = new URL(address).searchParams.get('t')
    call = async (path, body) => {
      // A bound, so a board that waits on a second launcher fails here instead of hanging the test.
      const response = await fetch(new URL(path, origin), { method: 'POST', headers: { 'x-board-token': token, 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(5000) })
      const text = await response.text()
      return { status: response.status, body: text === '' ? {} : JSON.parse(text) }
    }
    const ask = { asApp: true, waitRedeem: true, skipIfLaunching: true }
    // The first request is still waiting on its launcher.
    const first = call('/api/open', ask)
    for (let tries = 0; opened.length === 0 && tries < 100; tries++) await pause(20)
    assert.equal(opened.length, 1)
    const during = await call('/api/open', ask)
    assert.deepEqual(during.body, { isOpen: true, hasTried: true, isRedeemed: false }, 'a launch under way reads as a window started')
    assert.equal(opened.length, 1, 'no second launcher while the first is unanswered')
    // It says 'unknown', and its window has not loaded: still under way.
    answers[0]('unknown')
    assert.equal((await first).body.isOpen, true)
    const after = await call('/api/open', ask)
    assert.equal(after.body.isOpen, true)
    assert.equal(opened.length, 1, 'no second launcher while the first window may still load')
    // The test moves the board's clock. With a short opening time, a computer that stood still for a moment let the launch end
    // before the request above (#2718). At 45 s, past the board's own 30 s, the time given here still holds.
    const clockNow = Date.now
    let ahead = 45_000
    const clock = t.mock.method(Date, 'now', () => clockNow() + ahead)
    assert.equal((await call('/api/open', ask)).body.isOpen, true)
    assert.equal(opened.length, 1, 'no second launcher before the opening time is over')
    // Once it has passed with no window, a new request launches again.
    ahead = 60_001
    const later = call('/api/open', ask)
    for (let tries = 0; opened.length === 1 && tries < 100; tries++) await pause(20)
    assert.equal(opened.length, 2, 'a launch that brought no window in its opening time no longer stops one')
    // A launcher that said no ends the launch at once.
    answers[1]('failed')
    assert.equal((await later).body.isOpen, false)
    const retry = call('/api/open', ask)
    for (let tries = 0; opened.length === 2 && tries < 100; tries++) await pause(20)
    assert.equal(opened.length, 3, 'a launcher that said no is no launch under way')
    answers[2]('started')
    await retry
    clock.mock.restore()
  } finally {
    if (call !== null) {
      await call('/api/close', {}).catch(() => undefined)
      await isStopped
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
  }

  // From the command: a second run while the board's launcher has not answered.
  const cliRoot = mkdtempSync(join(tmpdir(), 'board-launch-second-run-'))
  const env = isolatedEnv(cliRoot, { AGENT_BOARD_OPEN_WAIT_MS: '1000' })
  const board = standInBoard(cliRoot, 'hold')
  try {
    const firstRun = new Promise(resolve => {
      const child = spawn(process.execPath, [board.script, '--html'], { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
      let out = ''
      child.stdout.setEncoding('utf8').on('data', chunk => { out += chunk })
      child.once('close', status => resolve({ status, stdout: out, stderr: '' }))
    })
    for (let tries = 0; board.launches().length === 0 && tries < 200; tries++) await pause(50)
    assert.deepEqual(board.launches().map(one => one.who), ['board'], 'the first run reached the board\'s launcher')
    const second = await runAsking(board.script, ['--html'], env)
    assert.equal(second.status, 0, second.stderr)
    const { link } = readPrintedLink(second, { wordings: [EN.boardPageLaunchedLink] })
    assert.equal(second.stdout.trim(), EN.boardPageLaunchedLink(link))
    assert.deepEqual(board.launches().map(one => one.who), ['board'], 'the second run started no second launcher')
    const result = await firstRun
    assert.equal(result.status, 0)
    assert.deepEqual(board.launches().map(one => one.who), ['board'])
  } finally {
    await stopAsking(cliRoot, board.script, env)
  }
})

test('an overlapping open request that fails does not end a launch still under way', async () => {
  // codex_748's edge on a7d821ab: a request that does not ask to skip (another caller) starts its own
  // launcher while the first is unanswered; when that one says no, the first is still under way.
  const root = mkdtempSync(join(tmpdir(), 'board-launch-overlap-'))
  const progress = join(root, 'progress.md')
  writeFileSync(progress, '# Progress\n## Demo\n### Synthetic task\n- [ ] Task 1\n')
  const folder = join(root, 'runtime')
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  const messages = join(root, 'messages')
  mkdirSync(messages)
  const opened = []
  const answers = []
  let stopped
  const isStopped = new Promise(done => { stopped = done })
  let call = null
  try {
    const address = await new Promise((resolve, reject) => {
      startServer({
        port: 0, messagesDirectory: messages, routes: [], s: EN, ping: {}, addressFile: join(folder, 'board.json'),
        view: () => buildView(parseProgress(readFileSync(progress, 'utf8')), [], null, Date.now(), 0, {}, EN),
        pending: () => [], act: () => '', tidy: () => '', clean: () => '', sweep: () => {}, sweepMs: 60_000,
        paste: () => ({ isAdded: false, note: '' }), failure: () => null, idleMs: 0,
        openRedeemMs: 20, openingMs: 5_000,
        // Each launcher's result is the next the test gives; no window loads its link.
        open: url => { opened.push(url); return new Promise(done => answers.push(done)) },
        onReady: url => { resolve(url); return true },
        onListenError: reject,
        onStop: () => { stopped(); reject(new Error('stopped before ready')) },
      })
    })
    const origin = `http://127.0.0.1:${new URL(address).port}`
    const token = new URL(address).searchParams.get('t')
    call = async (path, body) => {
      const response = await fetch(new URL(path, origin), { method: 'POST', headers: { 'x-board-token': token, 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(5000) })
      const text = await response.text()
      return { status: response.status, body: text === '' ? {} : JSON.parse(text) }
    }
    const ask = { asApp: true, waitRedeem: true, skipIfLaunching: true }
    // The command's launch, unanswered.
    const first = call('/api/open', ask)
    for (let tries = 0; opened.length === 0 && tries < 100; tries++) await pause(20)
    assert.equal(opened.length, 1)
    // Another caller's request, which does not ask to skip, starts its own launcher, and it says no.
    const other = call('/api/open', { asApp: true })
    for (let tries = 0; opened.length === 1 && tries < 100; tries++) await pause(20)
    assert.equal(opened.length, 2)
    answers[1]('failed')
    assert.equal((await other).body.isOpen, false)
    // The first launch is still under way: the next command starts no third launcher.
    const during = call('/api/open', ask)
    // A third launcher, if one starts, shows up here; it is answered so the request ends either way.
    for (let tries = 0; opened.length === 2 && tries < 10; tries++) await pause(20)
    const launchers = opened.length
    answers.slice(2).forEach(done => done('failed'))
    assert.equal(launchers, 2, 'no launcher while the first is unanswered')
    assert.deepEqual((await during).body, { isOpen: true, hasTried: true, isRedeemed: false }, 'the first launch still reads as under way')
    answers[0]('failed')
    assert.equal((await first).body.isOpen, false)
  } finally {
    if (call !== null) {
      await call('/api/close', {}).catch(() => undefined)
      await isStopped
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
  }
})

// Rows 2, 3 and 9 again, each against a run that does what this change adds, so a run that must
// not do it is told apart from a board that cannot (the existing tests above stay as guards).

test('a run that opens nothing prints no Opening line and brings nothing forward', async () => {
  const root = mkdtempSync(join(tmpdir(), 'board-opens-nothing-'))
  const front = frontStandIn(root)
  const env = isolatedEnv(root, front.env)
  const asTerminal = ttyPreload(root)
  const { board, page } = await boardWithPage(root, env, 'page-opens-nothing')
  try {
    const held = await page.hold(false)
    // On a terminal, a run that may open a window says so first and brings the open page forward.
    const may = await runAsking(board.script, ['--html'], env, asTerminal)
    assert.equal(may.status, 0, may.stderr)
    assert.equal(may.stdout.split('\n')[0], EN.boardPageOpening, may.stdout)
    const fronted = process.platform === 'win32' ? 1 : 0
    for (let tries = 0; tries < 100 && front.marks().length < fronted; tries++) await pause(50)
    assert.equal(front.marks().length, fronted, 'the open page was brought forward (Windows only)')
    // The same terminal and the same open page, with runs that open nothing.
    const runs = [['--html', '--no-open'], ['--html', 'over SSH'], ['--status'], ['--json'], ['--print']]
    for (const flags of runs) {
      const isSsh = flags[1] === 'over SSH'
      const result = await runAsking(board.script, isSsh ? ['--html'] : flags, isSsh ? { ...env, SSH_CONNECTION: '192.0.2.10 50000 192.0.2.20 22' } : env, asTerminal)
      assert.equal(result.status, 0, `${flags.join(' ')}: ${result.stderr}`)
      assert.doesNotMatch(result.stdout, /Opening Agent Board/, flags.join(' '))
    }
    await held.stop()
    const stopped = await runAsking(board.script, ['--stop'], env, asTerminal)
    assert.equal(stopped.status, 0, stopped.stderr)
    assert.doesNotMatch(stopped.stdout, /Opening Agent Board/, '--stop')
    assert.equal(front.marks().length, fronted, 'none of them brought a window forward')
    assert.deepEqual(board.launches(), [], 'none of them started a window')
  } finally {
    await stopAsking(root, board.script, env)
  }
})

test('inside an agent stdout keeps one bare address and no Opening line, which a terminal run prints first', async () => {
  // The real launchers, in a test process: they open no window, so the run ends with the bare
  // address an agent shows (#959). Inside an agent (CLAUDECODE), with no flag.
  const root = mkdtempSync(join(tmpdir(), 'board-agent-bare-'))
  const env = isolatedEnv(root, { CLAUDECODE: '1' })
  const progress = join(root, 'progress.md')
  const script = join(root, 'agent-board.mjs')
  writeFileSync(progress, '# Progress\n## Demo\n### Synthetic task\n- [ ] Task 1\n')
  writeFileSync(script, `globalThis.AGENT_BOARD = ${JSON.stringify({ path: progress, lang: 'en' })}\n${BOARD_SCRIPT}`)
  try {
    const piped = await runAsking(script, [], env)
    assert.equal(piped.status, 0, piped.stderr)
    const { link } = readPrintedLink(piped, { wordings: [EN.boardPageLink] })
    assert.equal(piped.stdout.trim(), link, 'one bare address, nothing before it')
    const onTerminal = await runAsking(script, [], env, ttyPreload(root))
    assert.equal(onTerminal.status, 0, onTerminal.stderr)
    const lines = onTerminal.stdout.split('\n').filter(Boolean)
    assert.equal(lines[0], EN.boardPageOpening, onTerminal.stdout)
    assert.equal(lines.length, 2, onTerminal.stdout)
    assert.equal(lines[1], readPrintedLink(onTerminal, { wordings: [EN.boardPageLink] }).link, 'the address stays the last line')
  } finally {
    await stopAsking(root, script, env)
  }
})

test('a hidden page that cannot answer approvals has the board open one keyed page, and stays counted as open', async () => {
  // The board's launcher says no, so what the run says shows how it counted the hidden page.
  const root = mkdtempSync(join(tmpdir(), 'board-hidden-unkeyed-'))
  const front = frontStandIn(root)
  const env = isolatedEnv(root, front.env)
  const { board, page, address } = await boardWithPage(root, env, 'page-hidden-unkeyed', 'refuses')
  try {
    // The page holds no approval secret and presses the switch: the board wants a keyed page.
    const origin = new URL(address).origin
    const pressed = await fetch(new URL('/api/approvals/switch', origin), { method: 'POST', headers: { 'x-board-token': page.session, origin, 'x-board-page': 'page-hidden-unkeyed', 'content-type': 'application/json' }, body: JSON.stringify({ enabled: false }) })
    assert.equal(pressed.status, 403)
    assert.equal((await pressed.json()).note, EN.approvalSwitchNoSecret)
    const held = await page.hold(false)
    const result = await runAsking(board.script, ['--html'], env)
    await held.stop()
    assert.equal(result.status, 0, result.stderr)
    // One launch, by the board, of a page with a one-time key; none by the command.
    const launches = board.launches()
    assert.deepEqual(launches.map(one => one.who), ['board'])
    assert.match(launches[0].target, /\/#o=[\w-]+&k=[\w-]+$/, 'the board opened a keyed page, its code after the #')
    // The hidden page still counts as open: no "No browser found", and it was not brought forward,
    // since a page that can answer approvals is what is wanted.
    const printed = readPrintedLink(result, { wordings: [EN.boardPageAlreadyOpenLink] }).link
    assert.equal(result.stdout.trim(), EN.boardPageAlreadyOpenLink(printed))
    assert.deepEqual(front.marks(), [])
  } finally {
    await stopAsking(root, board.script, env)
  }
})

test('a superseded tab that closes leaves the newer page counted as open', async () => {
  const root = mkdtempSync(join(tmpdir(), 'board-superseded-closes-'))
  const env = isolatedEnv(root)
  const { board, page, address } = await boardWithPage(root, env, 'page-closing')
  try {
    assert.equal((await page.ask(true)).status, 200)
    const current = await pageOn(address, 'page-current')
    assert.equal((await current.ask(true)).status, 200)
    // The older tab is told a newer page took over, so it closes itself; its pagehide sends page-gone.
    assert.deepEqual((await page.ask(true)).body, { moved: true, superseded: true })
    const origin = new URL(address).origin
    const gone = await fetch(new URL('/api/page-gone', origin), { method: 'POST', headers: { 'x-board-token': page.session, origin, 'x-board-page': 'page-closing', 'content-type': 'application/json' }, body: '{}' })
    await gone.arrayBuffer()
    assert.equal(gone.status, 200)
    // The next run counts the newer page as open: it starts no window and prints the already-open link.
    const result = await runAsking(board.script, ['--html'], env)
    assert.equal(result.status, 0, result.stderr)
    const { link } = readPrintedLink(result, { wordings: [EN.boardPageAlreadyOpenLink] })
    assert.equal(result.stdout.trim(), EN.boardPageAlreadyOpenLink(link))
    assert.deepEqual(board.launches(), [], 'no window was started')
  } finally {
    await stopAsking(root, board.script, env)
  }
})

test('a page between two requests when the run asks still has its window brought forward', async () => {
  // The page asked a moment ago and has no request waiting on the board when the run asks for the
  // mark. Its next request carries the mark, and the lookup waits for it (the stand-in asks as
  // that page would).
  const root = mkdtempSync(join(tmpdir(), 'board-front-between-'))
  const front = frontStandIn(root, 'asks')
  const env = isolatedEnv(root, front.env)
  const { board, page, address } = await boardWithPage(root, env, 'page-between')
  try {
    assert.equal((await page.ask(false)).status, 200)
    const result = await runAsking(board.script, ['--html'], { ...env, FRONT_PAGE: JSON.stringify({ address, id: 'page-between' }) })
    assert.equal(result.status, 0, result.stderr)
    const { link } = readPrintedLink(result, { wordings: [EN.boardPageAlreadyOpenLink] })
    assert.equal(result.stdout.trim(), EN.boardPageAlreadyOpenLink(link))
    assert.deepEqual(board.launches(), [], 'no window was started')
    if (process.platform === 'win32') {
      const records = front.records()
      assert.equal(records.length, 1, 'the run looked for the window')
      assert.match(records[0].mark ?? '', /^[0-9a-f]{12}$/)
      assert.equal(records[0].seen, true, 'the page put up the mark with its next request, in time for the lookup')
    } else assert.deepEqual(front.marks(), [], 'only Windows brings a window forward')
  } finally {
    await stopAsking(root, board.script, env)
  }
})
})
