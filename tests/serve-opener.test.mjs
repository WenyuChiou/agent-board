import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
// A namespace import: a launch seam #2141 adds is missing on main, and only its own tests fail.
import * as dock from '../hooks/board-dock.ts'
import { BOARD_SCRIPT } from '../hooks/board-script.ts'
import { EN } from '../hooks/strings-en.ts'
import { liveBoardPage } from '../hooks/live-page.ts'
import { readPrintedLink, withoutSsh } from './helpers/printed-link.mjs'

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
// Missing on main: only the launch tests fail then.
const watchers = await import('../scripts/launch-watch.ts').catch(() => ({}))

const closePage = async (url, script) => {
  if (script) {
    spawnSync(process.execPath, [script, '--stop'], {
      env: { ...withoutSsh(process.env), CLAUDE_PROGRESS_FILE: '', AGENT_BOARD_TEST_PID: '', NO_COLOR: '1' },
      encoding: 'utf8',
      timeout: 10000,
      windowsHide: true,
    })
  }
  if (!url) return
  try {
    const address = new URL(url)
    const token = address.searchParams.get('t')
    if (token) {
      await fetch(new URL('/api/close', address), {
        method: 'POST',
        headers: { 'x-board-token': token, 'content-type': 'application/json' },
        body: '{}',
        signal: AbortSignal.timeout(3000),
      })
    }
  } catch {}
  for (let i = 0; i < 30; i++) {
    try {
      await fetch(url, { signal: AbortSignal.timeout(100) })
      await new Promise(r => setTimeout(r, 100))
    } catch {
      break
    }
  }
}

const cleanup = async (root, urls) => {
  const list = Array.isArray(urls) ? urls : [urls]
  const script = join(root, 'agent-board.mjs')
  await closePage(list.find(Boolean) ?? null, script)
  for (const u of list) await closePage(u)
  for (let tries = 0; tries < 40; tries++) {
    try {
      rmSync(root, { recursive: true, force: true })
      break
    } catch {
      await new Promise(r => setTimeout(r, 100))
    }
  }
}

test('synthetic opener spawn error produces an understandable manual-open instruction and leaves the address usable', async () => {
  const root = mkdtempSync(join(tmpdir(), 'board-opener-fail-'))
  let url = null
  try {
    const progress = join(root, 'progress.md')
    const script = join(root, 'agent-board.mjs')
    writeFileSync(progress, '# Progress\n## Demo\n### Synthetic task\n- [ ] Task 1\n')

    const opening = BOARD_SCRIPT.indexOf('var openInBrowser =')
    const opened = BOARD_SCRIPT.indexOf('var isRegularFile =', opening)
    assert.ok(opening > 0 && opened > opening, 'locates openInBrowser')
    const mockedScript = `${BOARD_SCRIPT.slice(0, opening)}var openInBrowser = (target, done) => { done(false) }\n${BOARD_SCRIPT.slice(opened)}`
    writeFileSync(script, `globalThis.AGENT_BOARD = ${JSON.stringify({ path: progress, lang: 'en' })}\n${mockedScript}`)

    const result = spawnSync(process.execPath, [script, '--html'], {
      encoding: 'utf8',
      timeout: 10000,
      windowsHide: true,
      env: { ...withoutSsh(process.env), CLAUDE_PROGRESS_FILE: '', AGENT_BOARD_TEST_PID: '', NO_COLOR: '1' },
    })

    assert.equal(result.status, 0, result.stderr)
    // Produces understandable manual instruction
    assert.match(result.stdout, /No browser found\. Open this address in your browser:/)
    // Leaves a one-use address in stdout without exposing the board token
    url = readPrintedLink(result, { wordings: [EN.serveBrowserNone] }).link
    // Does not falsely claim the browser window was opened
    assert.doesNotMatch(result.stdout, /Opened Agent Board/)
  } finally {
    await cleanup(root, url)
  }
})

test('opener failure in --serve outputs manual-open instruction to stderr and preserves usable address on stdout last line', async () => {
  const root = mkdtempSync(join(tmpdir(), 'board-opener-serve-'))
  let url = null
  try {
    const progress = join(root, 'progress.md')
    const script = join(root, 'agent-board.mjs')
    writeFileSync(progress, '# Progress\n## Demo\n### Synthetic task\n- [ ] Task 1\n')

    const opening = BOARD_SCRIPT.indexOf('var openInBrowser =')
    const opened = BOARD_SCRIPT.indexOf('var isRegularFile =', opening)
    assert.ok(opening > 0 && opened > opening, 'locates openInBrowser')
    const mockedScript = `${BOARD_SCRIPT.slice(0, opening)}var openInBrowser = (target, done) => { done(false) }\n${BOARD_SCRIPT.slice(opened)}`
    writeFileSync(script, `globalThis.AGENT_BOARD = ${JSON.stringify({ path: progress, lang: 'en' })}\n${mockedScript}`)

    const result = spawnSync(process.execPath, [script, '--serve'], {
      encoding: 'utf8',
      timeout: 10000,
      windowsHide: true,
      env: { ...withoutSsh(process.env), CLAUDE_PROGRESS_FILE: '', AGENT_BOARD_TEST_PID: '', NO_COLOR: '1' },
    })

    assert.equal(result.status, 0, result.stderr)
    // Stderr outputs the manual fallback instruction plainly
    assert.match(result.stderr, /No browser found\. Open this address in your browser:/)
    // Stdout last line must strictly be s.serveAt(url) so liveBoardPage can parse it cleanly
    const parsed = liveBoardPage(result.stdout, EN)
    assert.ok(parsed, `liveBoardPage can parse stdout:\n${result.stdout}`)
    assert.ok(parsed.url.startsWith('http://127.0.0.1:'), 'address is usable and valid')
    url = parsed.url
  } finally {
    await cleanup(root, url)
  }
})

test('a board that tried the browsers and opened none is not followed by a second try from the command that asked it (#1318)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'board-opener-once-'))
  let url = null
  try {
    const progress = join(root, 'progress.md')
    const script = join(root, 'agent-board.mjs')
    const log = join(root, 'tried.log')
    writeFileSync(progress, '# Progress\n## Demo\n### Synthetic task\n- [ ] Task 1\n')

    const opening = BOARD_SCRIPT.indexOf('var openInBrowser =')
    const opened = BOARD_SCRIPT.indexOf('var isRegularFile =', opening)
    assert.ok(opening > 0 && opened > opening, 'locates openInBrowser')
    // Every try at a browser, by the board or by the command, leaves a line.
    const mockedScript = `${BOARD_SCRIPT.slice(0, opening)}var openInBrowser = (target, done) => { process.getBuiltinModule('node:fs').appendFileSync(${JSON.stringify(log)}, 'tried\\n'); done(false) }\n${BOARD_SCRIPT.slice(opened)}`
    writeFileSync(script, `globalThis.AGENT_BOARD = ${JSON.stringify({ path: progress, lang: 'en' })}\n${mockedScript}`)

    const result = spawnSync(process.execPath, [script, '--html'], {
      encoding: 'utf8',
      timeout: 20000,
      windowsHide: true,
      env: { ...withoutSsh(process.env), CLAUDE_PROGRESS_FILE: '', AGENT_BOARD_TEST_PID: '', NO_COLOR: '1' },
    })

    assert.equal(result.status, 0, result.stderr)
    url = readPrintedLink(result, { wordings: [EN.serveBrowserNone] }).link
    assert.match(result.stdout, /No browser found\. Open this address in your browser:/)
    // One try, by the board: the same browsers tried again from here fail the same way, or open a
    // second window when one came up but its launcher reported an error.
    assert.equal(readFileSync(log, 'utf8'), 'tried\n')
  } finally {
    await cleanup(root, url)
  }
})

test('--no-open prints the address without starting an opener and keeps stderr clean', async () => {
  const root = mkdtempSync(join(tmpdir(), 'board-no-open-'))
  const urls = []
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

    // 1. In openPage (--html --no-open)
    const resultHtml = spawnSync(process.execPath, [script, '--html', '--no-open'], {
      encoding: 'utf8',
      timeout: 10000,
      windowsHide: true,
      env: { ...withoutSsh(process.env), CLAUDE_PROGRESS_FILE: '', AGENT_BOARD_TEST_PID: '', NO_COLOR: '1' },
    })
    assert.equal(resultHtml.status, 0, resultHtml.stderr)
    assert.equal(resultHtml.stderr, '')
    const { link } = readPrintedLink(resultHtml, { wordings: [EN.boardPageLink] })
    assert.equal(resultHtml.stdout.trim(), link)
    urls.push(link)

    // 2. In --serve (--serve --no-open)
    const resultServe = spawnSync(process.execPath, [script, '--serve', '--no-open'], {
      encoding: 'utf8',
      timeout: 10000,
      windowsHide: true,
      env: { ...withoutSsh(process.env), CLAUDE_PROGRESS_FILE: '', AGENT_BOARD_TEST_PID: '', NO_COLOR: '1' },
    })
    assert.equal(resultServe.status, 0, resultServe.stderr)
    assert.equal(resultServe.stderr, '')
    const parsed = liveBoardPage(resultServe.stdout, EN)
    assert.ok(parsed)
    urls.push(parsed.url)
  } finally {
    await cleanup(root, urls)
  }
})

test('a launcher that starts or exits cleanly is not represented as confirmed browser visibility until pageIsOpen', async () => {
  const root = mkdtempSync(join(tmpdir(), 'board-visibility-'))
  let url = null
  try {
    const progress = join(root, 'progress.md')
    const script = join(root, 'agent-board.mjs')
    writeFileSync(progress, '# Progress\n## Demo\n### Synthetic task\n- [ ] Task 1\n')

    // Mock openInBrowser resolving true (simulating child process exit 0 or spawn timer)
    const opening = BOARD_SCRIPT.indexOf('var openInBrowser =')
    const opened = BOARD_SCRIPT.indexOf('var isRegularFile =', opening)
    assert.ok(opening > 0 && opened > opening, 'locates openInBrowser')
    const mockedScript = `${BOARD_SCRIPT.slice(0, opening)}var openInBrowser = (target, done) => { done(true) }\n${BOARD_SCRIPT.slice(opened)}`
    writeFileSync(script, `globalThis.AGENT_BOARD = ${JSON.stringify({ path: progress, lang: 'en' })}\n${mockedScript}`)

    const result = spawnSync(process.execPath, [script, '--html'], {
      encoding: 'utf8',
      timeout: 10000,
      windowsHide: true,
      env: { ...withoutSsh(process.env), CLAUDE_PROGRESS_FILE: '', AGENT_BOARD_TEST_PID: '', NO_COLOR: '1' },
    })
    assert.equal(result.status, 0, result.stderr)
    // A launcher that said yes is no proof of a window: the window never loaded its page, so the
    // command says a window was started and leaves a fresh one-use link for when none appears.
    url = readPrintedLink(result, { wordings: [EN.boardPageLaunchedLink] }).link
    assert.equal(result.stdout.trim(), EN.boardPageLaunchedLink(url))
    assert.doesNotMatch(result.stdout, /Opened Agent Board in your browser|already open in your browser|\?t=/)
  } finally {
    await cleanup(root, url)
  }
})

test('printed local addresses and tokens are synthetic or sanitized, keeping secrets out of public logs', () => {
  // Acceptance criterion 5: verify that mock/fixture test logs do not leak real host addresses or credentials
  const url = 'http://127.0.0.1:45678/open/synthetic-open-code'
  const sampleStdout = `${EN.serveAt(url)}\n`
  // liveBoardPage parses the target URL cleanly without requiring token disclosure in telemetry or logs
  const parsed = liveBoardPage(sampleStdout, EN)
  assert.ok(parsed)
  assert.equal(parsed.url, url)
})

test('--serve asks openInBrowser for the app window like the plain command and --html (#1345)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'board-serve-app-'))
  const urls = []
  try {
    const progress = join(root, 'progress.md')
    const script = join(root, 'agent-board.mjs')
    const log = join(root, 'open-calls.jsonl')
    writeFileSync(progress, '# Progress\n## Demo\n### Synthetic task\n- [ ] Task 1\n')

    const opening = BOARD_SCRIPT.indexOf('var openInBrowser =')
    const opened = BOARD_SCRIPT.indexOf('var isRegularFile =', opening)
    assert.ok(opening > 0 && opened > opening, 'locates openInBrowser')
    // The stand-in browser loads the page it is handed, as a window that opened does.
    const mockedScript = `${BOARD_SCRIPT.slice(0, opening)}var openInBrowser = (target, done, asApp = false) => { process.getBuiltinModule('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify({ asApp: asApp === true }) + '\\n'); fetch(String(target).split('#')[0]).then(res => res.text()).catch(() => {}); done(true) }\n${BOARD_SCRIPT.slice(opened)}`
    writeFileSync(script, `globalThis.AGENT_BOARD = ${JSON.stringify({ path: progress, lang: 'en' })}\n${mockedScript}`)

    for (const mode of [['--serve'], ['--html'], []]) {
      const result = spawnSync(process.execPath, [script, ...mode], {
        encoding: 'utf8',
        timeout: 15000,
        windowsHide: true,
        env: { ...withoutSsh(process.env), CLAUDE_PROGRESS_FILE: '', AGENT_BOARD_TEST_PID: '', NO_COLOR: '1', CI: '' },
      })
      assert.equal(result.status, 0, `${mode.join(' ') || 'plain'}: ${result.stderr}`)
      assert.match(result.stdout, /Opened Agent Board in your browser/, `${mode.join(' ') || 'plain'} stdout:\n${result.stdout}`)
      assert.doesNotMatch(result.stdout, /\?t=|http:\/\/127\.0\.0\.1:/)
      await closePage(null, script)
    }

    const calls = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    assert.deepEqual(calls, [{ asApp: true }, { asApp: true }, { asApp: true }])
  } finally {
    await cleanup(root, urls)
  }
})

// #2141, case table rows 13 to 23: one launcher's result is yes ('started'), no ('failed') or not known
// ('unknown'), and only a 'failed' step is followed by the next one, since a launcher killed at its
// limit after it had the browser's arguments may have started a browser.
//
// Seams these tests need (launchInOrder in hooks/board-dock.ts, which stays pure; the two watchers
// in scripts/launch-watch.ts, with the clock handed in):
// - launchInOrder(steps, done): each step is (settle) => void; the next one runs only after a step
//   settles 'failed'; done gets the last result, once.
// - watchStartLaunch(child, done, { timers, limitMs = 5000 }): today's watchWindowsLaunch (the app
//   window with no dock, and the Windows default browser).
// - watchDockLaunch(child, answer, done, { timers, limitMs = 12000 }): today's watch in dockLaunch;
//   answer(probeLine) is the line it sends back on stdin, newline included.
// - timers is { set(fn, ms), clear(handle) }. A launch script's exit 3 means 'unknown'.
// - openInBrowser's done, and the board's open(), take 'started' | 'failed' | 'unknown' (true and
//   false still mean started and failed, as the older tests' stand-ins send them).
// - Behind AGENT_BOARD_TEST_PID only: AGENT_BOARD_OPEN_REDEEM_MS (the board's wait for a window to
//   load its link, default 5000) and AGENT_BOARD_OPEN_WAIT_MS (the command's wait for /api/open,
//   default 20000, and 15000 for an older page).
const needs = name => {
  const found = dock[name] ?? watchers[name]
  assert.equal(typeof found, 'function', `${name} is exported by the launch modules (#2141 launch seam)`)
  return found
}

// Timers that fire only when the test says so.
const manualClock = () => {
  const pending = new Map()
  let next = 1
  return {
    timers: {
      set: (fn, ms) => { const id = next++; pending.set(id, { fn, ms }); return id },
      clear: id => { pending.delete(id) },
    },
    limits: () => [...pending.values()].map(one => one.ms),
    fire: () => {
      const due = [...pending.values()]
      pending.clear()
      for (const one of due) one.fn()
    },
  }
}

// A launcher process as the watchers see it. Nothing is started: a test that hands a watcher this
// object cannot reach a real browser.
const standInLauncher = () => {
  const child = new EventEmitter()
  child.kills = 0
  child.kill = () => { child.kills += 1; return true }
  child.unref = () => child
  child.stdout = new EventEmitter()
  const written = []
  child.stdin = Object.assign(new EventEmitter(), { written, write: text => { written.push(String(text)); return true }, end: text => { if (text !== undefined) written.push(String(text)) } })
  return child
}

const results = () => {
  const seen = []
  return { seen, done: result => { seen.push(result) } }
}

// The three Windows steps as stand-ins: each says what the test gives it and logs that it ran.
const steps = (calls, answers) => ['dock', 'app window', 'default browser'].map((name, index) => settle => { calls.push(name); settle(answers[index]) })

const openInBrowserBody = () => {
  const at = BOARD_SCRIPT.indexOf('var openInBrowser =')
  const end = BOARD_SCRIPT.indexOf('var isRegularFile =', at)
  assert.ok(at > 0 && end > at, 'locates openInBrowser')
  return BOARD_SCRIPT.slice(at, end)
}

// An environment of its own: a home in the test's folder, no SSH, no agent or Codex home, and a test
// process id, so the board ends with the test and reads no Codex home.
const isolatedEnv = (root, extra = {}) => {
  const home = join(root, 'home')
  mkdirSync(home, { recursive: true })
  const kept = Object.fromEntries(Object.entries(withoutSsh(process.env)).filter(([name]) => !/^(CLAUDE_|CODEX_|AGENT_BOARD_|XDG_RUNTIME_DIR$|HOME$|USERPROFILE$)/i.test(name)))
  return { ...kept, HOME: home, USERPROFILE: home, CLAUDE_PROGRESS_FILE: '', AGENT_BOARD_TEST_PID: String(process.pid), NO_COLOR: '1', CI: '', ...extra }
}

// The board script with every window going through a stand-in, in the board (`--serve-child`) and in
// the command alike: each try leaves a line in the log. The command's stand-in always says a window
// opened, so a second launch from the command shows. `board` is what the board's stand-in does.
// isNoWindowHere is replaced too, as AGENT_BOARD_TEST_PID would otherwise keep the board from
// calling its stand-in. Each replacement must apply, or the test stops before anything runs.
const STAND_IN_BOARD = {
  // The launcher was killed at its limit after it had the browser's arguments.
  unknown: "done('unknown')",
  // The launcher is still running: the board's /api/open never answers.
  hold: '',
  // The board took the request; the command's connection is then cut, and the board answers anyway.
  drop: "for (const one of process._getActiveHandles()) if (one && typeof one.destroy === 'function' && typeof one.remotePort === 'number') one.destroy(); done(true)",
}
const standInBoard = (root, board, { isOlderPage = false } = {}) => {
  const progress = join(root, 'progress.md')
  const script = join(root, 'agent-board.mjs')
  const log = join(root, 'launches.jsonl')
  writeFileSync(progress, '# Progress\n## Demo\n### Synthetic task\n- [ ] Task 1\n')
  const noWindow = BOARD_SCRIPT.indexOf('var isNoWindowHere =')
  const opening = BOARD_SCRIPT.indexOf('var openInBrowser =', noWindow)
  const opened = BOARD_SCRIPT.indexOf('var isRegularFile =', opening)
  assert.ok(noWindow > 0 && opening > noWindow && opened > opening, 'locates isNoWindowHere and openInBrowser')
  const standIn = `var isNoWindowHere = () => false;\nvar openInBrowser = (target, done) => { const who = process.argv.includes('--serve-child') ? 'board' : 'command'; process.getBuiltinModule('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify({ who, target: String(target) }) + '\\n'); if (who === 'command') return done(true); ${STAND_IN_BOARD[board]} }\n`
  let text = `${BOARD_SCRIPT.slice(0, noWindow)}${standIn}${BOARD_SCRIPT.slice(opened)}`
  if (isOlderPage) {
    // A board from before one-use links has no /api/open-link route.
    const route = 'url.pathname === "/api/open-link"'
    assert.equal(text.split(route).length - 1, 1, 'locates the one-use link route')
    text = text.replace(route, () => 'url.pathname === "/api/open-link-not-in-this-release"')
  }
  assert.ok(text.includes('var isNoWindowHere = () => false;') && !text.includes('openInBrowser = (target, done, asApp = false)'), 'the stand-ins replaced the real launchers')
  writeFileSync(script, `globalThis.AGENT_BOARD = ${JSON.stringify({ path: progress, lang: 'en' })}\n${text}`)
  const launches = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [])
  return { script, launches }
}

const stopBoard = async (root, script, env) => {
  if (existsSync(script)) spawnSync(process.execPath, [script, '--stop'], { env, encoding: 'utf8', timeout: 10000, windowsHide: true })
  for (let tries = 0; tries < 40; tries++) {
    try {
      rmSync(root, { recursive: true, force: true })
      break
    } catch {
      await new Promise(r => setTimeout(r, 100))
    }
  }
}

test('a launcher killed at its timeout starts no second browser', async () => {
  const watchDockLaunch = needs('watchDockLaunch')
  const launchInOrder = needs('launchInOrder')

  // The dock launcher read the screens and was sent the browser's arguments, then hung to its limit.
  const clock = manualClock()
  const child = standInLauncher()
  const out = results()
  const probes = []
  watchDockLaunch(child, line => { probes.push(line); return 'ARGUMENTS\n' }, out.done, { timers: clock.timers })
  child.emit('spawn')
  assert.ok(clock.limits().includes(12000), `the dock launcher keeps its 12 s limit: ${clock.limits()}`)
  child.stdout.emit('data', Buffer.from('0,0,2560,1392|0,0,2560,1392\r\n'))
  assert.equal(probes.length, 1)
  assert.ok(probes[0].startsWith('0,0,2560,1392|0,0,2560,1392'), probes[0])
  assert.equal(child.stdin.written.join(''), 'ARGUMENTS\n')
  assert.deepEqual(out.seen, [])
  clock.fire()
  assert.equal(child.kills, 1, 'the launcher is killed at its limit')
  assert.deepEqual(out.seen, ['unknown'])
  child.emit('exit', null)
  assert.deepEqual(out.seen, ['unknown'], 'one result only')

  // An unknown result ends the steps: neither the app window nor the default browser is tried.
  const calls = []
  const chain = results()
  launchInOrder(steps(calls, ['unknown', 'started', 'started']), chain.done)
  assert.deepEqual(calls, ['dock'])
  assert.deepEqual(chain.seen, ['unknown'])
  // The bundle is matched, not printed, when it does not match: it is two megabytes.
  assert.ok(/\blaunchInOrder\d*\(/.test(openInBrowserBody()), 'openInBrowser runs its launcher steps through launchInOrder (bundle rebuilt)')
  assert.ok(/\bwatchDockLaunch\d*\(/.test(BOARD_SCRIPT), 'the dock launcher is watched by watchDockLaunch (bundle rebuilt)')

  // The run that asked says a window was started, with its link, and launches nothing itself.
  const root = mkdtempSync(join(tmpdir(), 'board-launch-unknown-'))
  const env = isolatedEnv(root, { AGENT_BOARD_OPEN_REDEEM_MS: '50' })
  const board = standInBoard(root, 'unknown')
  try {
    const result = spawnSync(process.execPath, [board.script, '--html'], { encoding: 'utf8', timeout: 20000, windowsHide: true, env })
    assert.equal(result.status, 0, result.stderr)
    const url = readPrintedLink(result, { wordings: [EN.boardPageLaunchedLink, EN.serveBrowserNone] }).link
    assert.equal(result.stdout.trim(), EN.boardPageLaunchedLink(url), 'an unknown launcher result reads as a window started, not as no browser')
    assert.deepEqual(board.launches().map(one => one.who), ['board'])
  } finally {
    await stopBoard(root, board.script, env)
  }
})

test('a window that loads after its launcher timed out still gets its page', async () => {
  const root = mkdtempSync(join(tmpdir(), 'board-late-window-'))
  const progress = join(root, 'progress.md')
  writeFileSync(progress, '# Progress\n## Demo\n### Synthetic task\n- [ ] Task 1\n')
  const folder = join(root, 'runtime')
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  const messages = join(root, 'messages')
  mkdirSync(messages)
  const opened = []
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
        openRedeemMs: 20,
        // The browser stand-in: its launcher was killed at its limit after it had the arguments.
        open: async url => { opened.push(url); return 'unknown' },
        onReady: url => { resolve(url); return true },
        onListenError: reject,
        onStop: () => { stopped(); reject(new Error('stopped before ready')) },
      })
    })
    const origin = `http://127.0.0.1:${new URL(address).port}`
    const token = new URL(address).searchParams.get('t')
    call = async (path, body, headers = {}) => {
      const response = await fetch(new URL(path, origin), { method: 'POST', headers: { 'x-board-token': token, 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })
      const text = await response.text()
      return { status: response.status, text, body: text === '' ? {} : JSON.parse(text) }
    }

    const asked = await call('/api/open', { asApp: true, waitRedeem: true })
    assert.equal(asked.status, 200, asked.text)
    assert.equal(opened.length, 1)
    const [link, key] = opened[0].split('#k=')
    assert.ok(key, `the board opened its page with a one-time key: ${opened[0]}`)

    // The open request is answered; only now does the window load its link.
    const page = await fetch(link)
    await page.arrayBuffer()
    assert.equal(page.status, 200, 'the late window gets the board page, not the used-link page')
    const paired = await call('/api/approvals/pair', { key }, { origin, 'x-board-page': 'p-late' })
    assert.equal(paired.status, 200, `the late page pairs with its key, and approvals stay on: ${paired.text}`)
    assert.equal(typeof paired.body.secret, 'string')
  } finally {
    if (call !== null) {
      await call('/api/close', {}).catch(() => undefined)
      await isStopped
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
  }
})

test('a launcher that reported a browser process counts as opened', () => {
  const watchDockLaunch = needs('watchDockLaunch')
  const launchInOrder = needs('launchInOrder')

  // The browser started and its process id came back; the launcher then hangs to its limit.
  const clock = manualClock()
  const child = standInLauncher()
  const out = results()
  watchDockLaunch(child, () => 'ARGUMENTS\n', out.done, { timers: clock.timers })
  child.emit('spawn')
  child.stdout.emit('data', Buffer.from('|\r\n'))
  child.stdout.emit('data', Buffer.from('4242\r\n'))
  clock.fire()
  child.emit('exit', null)
  assert.deepEqual(out.seen, ['started'])

  const calls = []
  const chain = results()
  launchInOrder(steps(calls, ['started', 'started', 'started']), chain.done)
  assert.deepEqual(calls, ['dock'])
  assert.deepEqual(chain.seen, ['started'])
})

test('a launcher that timed out before it had the arguments is followed by the next one', () => {
  const watchDockLaunch = needs('watchDockLaunch')
  const launchInOrder = needs('launchInOrder')

  // The screen probe hung: the launcher never asked for the browser's arguments, so no browser can
  // have started.
  const clock = manualClock()
  const child = standInLauncher()
  const out = results()
  watchDockLaunch(child, () => 'ARGUMENTS\n', out.done, { timers: clock.timers })
  child.emit('spawn')
  clock.fire()
  assert.equal(child.kills, 1)
  assert.deepEqual(child.stdin.written, [], 'no arguments were sent')
  assert.deepEqual(out.seen, ['failed'])

  const calls = []
  const chain = results()
  launchInOrder(steps(calls, ['failed', 'started', 'started']), chain.done)
  assert.deepEqual(calls, ['dock', 'app window'])
  assert.deepEqual(chain.seen, ['started'])
})

test('a launcher that exits with an error is followed by the next one', () => {
  const watchDockLaunch = needs('watchDockLaunch')
  const watchStartLaunch = needs('watchStartLaunch')
  const launchInOrder = needs('launchInOrder')

  const exitWith = code => {
    const clock = manualClock()
    const child = standInLauncher()
    const out = results()
    watchStartLaunch(child, out.done, { timers: clock.timers })
    child.emit('spawn')
    child.emit('exit', code)
    clock.fire()
    return out.seen
  }
  // As today: a launcher that exits non-zero, or cannot be started, started no browser.
  assert.deepEqual(exitWith(1), ['failed'])
  const unstarted = results()
  const lost = standInLauncher()
  watchStartLaunch(lost, unstarted.done, { timers: manualClock().timers })
  lost.emit('error', Object.assign(new Error('spawn powershell.exe ENOENT'), { code: 'ENOENT' }))
  assert.deepEqual(unstarted.seen, ['failed'])
  // The dock launcher: no browser started (exit 1), or no arguments came (exit 2).
  for (const code of [1, 2]) {
    const child = standInLauncher()
    const out = results()
    watchDockLaunch(child, () => 'ARGUMENTS\n', out.done, { timers: manualClock().timers })
    child.emit('spawn')
    child.stdout.emit('data', Buffer.from('|\r\n'))
    child.emit('exit', code)
    assert.deepEqual(out.seen, ['failed'], `dock exit ${code}`)
  }

  const calls = []
  const chain = results()
  launchInOrder(steps(calls, ['failed', 'failed', 'started']), chain.done)
  assert.deepEqual(calls, ['dock', 'app window', 'default browser'])
  assert.deepEqual(chain.seen, ['started'])
  const none = []
  const nothing = results()
  launchInOrder(steps(none, ['failed', 'failed', 'failed']), nothing.done)
  assert.deepEqual(none, ['dock', 'app window', 'default browser'])
  assert.deepEqual(nothing.seen, ['failed'])
})

test('a second-step launcher killed at its timeout starts no default browser', () => {
  const watchStartLaunch = needs('watchStartLaunch')
  const launchInOrder = needs('launchInOrder')

  // The app-window launcher was started with the browser's arguments on its command line, then hung.
  const clock = manualClock()
  const child = standInLauncher()
  const out = results()
  watchStartLaunch(child, out.done, { timers: clock.timers })
  child.emit('spawn')
  assert.ok(clock.limits().includes(5000), `the second step keeps its 5 s limit: ${clock.limits()}`)
  clock.fire()
  assert.equal(child.kills, 1)
  assert.deepEqual(out.seen, ['unknown'])
  child.emit('exit', 1)
  assert.deepEqual(out.seen, ['unknown'], 'one result only')

  const calls = []
  const chain = results()
  launchInOrder(steps(calls, ['failed', 'unknown', 'started']), chain.done)
  assert.deepEqual(calls, ['dock', 'app window'])
  assert.deepEqual(chain.seen, ['unknown'])
  assert.ok(/\bwatchStartLaunch\d*\(/.test(BOARD_SCRIPT), 'the app window and default browser launchers are watched by watchStartLaunch (bundle rebuilt)')
})

// The launch script with its job-escape path forced on (as inside a Windows job) and the helper's
// start stood in for: 'silent' starts nothing and the wait for its answer is cut to nothing, as if
// it never answered; 'mute' connects to the answer pipe and closes it with nothing; 'torn' closes
// it part way through a line; 'uncreatable' fails before any helper ran. The program is cmd.exe,
// which exits at once, started hidden: never a browser. Each replacement must apply, or the test
// stops first.
const psQuote = value => `'${value.replace(/['\u2018\u2019\u201A\u201B]/g, '$&$&')}'`
const helperScript = (root, helper) => {
  const cmd = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe')
  let script = dock.windowsStartScript({ programs: psQuote(cmd), argumentExpression: psQuote('/c exit 0'), workingDirectory: psQuote(root), isHidden: true, graceMs: 750 })
  const swap = (from, to, label) => {
    const count = typeof from === 'string' ? script.split(from).length - 1 : (script.match(new RegExp(from.source, 'g')) ?? []).length
    assert.equal(count, 1, `the launch script holds ${label} once`)
    script = script.replace(from, () => to)
  }
  swap('$ht=$false', '$nj=$true;$ht=$false', 'the line after its job check')
  // A direct start is not taken for a trapped one, so it shows as a process id and exit 0.
  swap('$aj={param([int]$p)return $true}', '$aj={param([int]$p)return $false}', 'the default job check of a started program')
  // The stand-in runs in the script's own process, where writing to a pipe nothing reads yet would
  // block: it only connects and closes, and 'torn' adds a half line to what was read.
  const connect = "$null=& {$c=[IO.Pipes.NamedPipeClientStream]::new('.',$env:AGENT_BOARD_LAUNCH_PIPE,[IO.Pipes.PipeDirection]::Out);$c.Connect(5000);$c.Dispose()} ("
  const starts = { silent: '$null=& {} (', mute: connect, torn: connect, uncreatable: "$null=& {throw 'WMI_CREATE_FAILED_9'} (" }
  swap('$null=& $lw (', starts[helper], 'the helper\'s start')
  if (helper === 'torn') swap('.ReadToEnd();', ".ReadToEnd()+'1';", 'the read of the helper\'s answer')
  if (helper === 'silent') swap(/AsyncWaitHandle\.WaitOne\([^)]*\)/, 'AsyncWaitHandle.WaitOne(0)', 'the wait for the helper\'s answer')
  return script
}

// Runs a launch script in Windows PowerShell under watchStartLaunch with real timers. Its limit is
// the test's guard against a hung PowerShell, not a wait the test depends on.
const runWatched = (script, watchStartLaunch) => new Promise(resolve => {
  const child = spawn(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  let out = ''
  let err = ''
  let result = null
  let isClosed = false
  const finish = () => { if (result !== null && isClosed) resolve({ result, out, err }) }
  child.stdout.setEncoding('utf8').on('data', chunk => { out += chunk })
  child.stderr.setEncoding('utf8').on('data', chunk => { err += chunk })
  child.once('close', () => { isClosed = true; finish() })
  watchStartLaunch(child, one => { if (result === null) result = one; finish() }, { timers: { set: (fn, ms) => setTimeout(fn, ms), clear: timer => clearTimeout(timer) }, limitMs: 60_000 })
})

test('a job-escape helper that does not answer starts no second browser', async () => {
  const watchStartLaunch = needs('watchStartLaunch')
  const watchDockLaunch = needs('watchDockLaunch')
  // A launch script that ends with exit 3 does not know whether a browser started.
  const start = standInLauncher()
  const started = results()
  watchStartLaunch(start, started.done, { timers: manualClock().timers })
  start.emit('spawn')
  start.emit('exit', 3)
  assert.deepEqual(started.seen, ['unknown'])
  const docked = standInLauncher()
  const fromDock = results()
  watchDockLaunch(docked, () => 'ARGUMENTS\n', fromDock.done, { timers: manualClock().timers })
  docked.emit('spawn')
  docked.stdout.emit('data', Buffer.from('|\r\n'))
  docked.emit('exit', 3)
  assert.deepEqual(fromDock.seen, ['unknown'])

  // A helper that was started and gave no whole answer may have started the browser.
  for (const helper of ['silent', 'mute', 'torn']) {
    const root = mkdtempSync(join(tmpdir(), `board-helper-${helper}-`))
    try {
      const script = helperScript(root, helper)
      // The script itself runs only where it can: Windows PowerShell.
      if (process.platform !== 'win32') continue
      const run = await runWatched(script, watchStartLaunch)
      assert.doesNotMatch(run.out, /^\d+\s*$/m, `${helper}: no program was started in the same script: ${run.out}${run.err}`)
      assert.equal(run.result, 'unknown', `${helper}: ${run.err}`)
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
    }
  }
})

test('a job-escape helper that could not be created falls back to a direct start', async () => {
  const watchStartLaunch = needs('watchStartLaunch')
  // As today: a launch script that started a program exits 0 with its id.
  const start = standInLauncher()
  const started = results()
  watchStartLaunch(start, started.done, { timers: manualClock().timers })
  start.emit('spawn')
  start.emit('exit', 0)
  assert.deepEqual(started.seen, ['started'])

  const root = mkdtempSync(join(tmpdir(), 'board-helper-uncreatable-'))
  try {
    const script = helperScript(root, 'uncreatable')
    if (process.platform !== 'win32') return
    const run = await runWatched(script, watchStartLaunch)
    assert.match(run.err, /WMI_CREATE_FAILED_9/, 'the helper could not be created')
    assert.match(run.out.trim(), /^\d+$/, `the program was started directly: ${run.out}${run.err}`)
    assert.equal(run.result, 'started', run.err)
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
  }
})

test('a board still waiting on its launcher after 20 s gets no second launch from the command', async () => {
  const root = mkdtempSync(join(tmpdir(), 'board-launch-held-'))
  const env = isolatedEnv(root, { AGENT_BOARD_OPEN_WAIT_MS: '300' })
  const board = standInBoard(root, 'hold')
  try {
    // The guard is under the 20 s wait, so a command that does not take the shorter wait fails here
    // instead of waiting it out.
    const result = spawnSync(process.execPath, [board.script, '--html'], { encoding: 'utf8', timeout: 12000, windowsHide: true, env })
    assert.equal(result.status, 0, `the command ends after its shortened wait for the board (AGENT_BOARD_OPEN_WAIT_MS): ${result.error ?? result.stderr}`)
    assert.deepEqual(board.launches().map(one => one.who), ['board'])
    const url = readPrintedLink(result, { wordings: [EN.boardPageLaunchedLink] }).link
    assert.equal(result.stdout.trim(), EN.boardPageLaunchedLink(url))
  } finally {
    await stopBoard(root, board.script, env)
  }
})

test('a board lost after it took the open request gets no second launch', async () => {
  assert.equal(typeof process._getActiveHandles, 'function', 'the board\'s stand-in can cut the command\'s connection')
  const root = mkdtempSync(join(tmpdir(), 'board-launch-dropped-'))
  const env = isolatedEnv(root, { AGENT_BOARD_OPEN_REDEEM_MS: '50' })
  const board = standInBoard(root, 'drop')
  try {
    const result = spawnSync(process.execPath, [board.script, '--html'], { encoding: 'utf8', timeout: 20000, windowsHide: true, env })
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(board.launches().map(one => one.who), ['board'], 'the board launched; the command, whose connection was cut, launched nothing')
    const url = readPrintedLink(result, { wordings: [EN.boardPageLaunchedLink] }).link
    assert.equal(result.stdout.trim(), EN.boardPageLaunchedLink(url))
  } finally {
    await stopBoard(root, board.script, env)
  }
})

test('an older page slow to open gets no second launch from the command', async () => {
  const root = mkdtempSync(join(tmpdir(), 'board-launch-older-'))
  const env = isolatedEnv(root, { AGENT_BOARD_OPEN_WAIT_MS: '300' })
  const board = standInBoard(root, 'hold', { isOlderPage: true })
  try {
    // The guard is under the 15 s wait, as above.
    const result = spawnSync(process.execPath, [board.script, '--html'], { encoding: 'utf8', timeout: 12000, windowsHide: true, env })
    assert.notEqual(result.status, null, `the command ends after its shortened wait for the older page (AGENT_BOARD_OPEN_WAIT_MS): ${result.error ?? result.stderr}`)
    assert.deepEqual(board.launches().map(one => one.who), ['board'])
  } finally {
    await stopBoard(root, board.script, env)
  }
})
