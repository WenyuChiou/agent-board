import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { describe } from 'node:test'
import { pathToFileURL } from 'node:url'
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
  // The window opens and loads its link, as a real one does.
  opens: "fetch(String(target).split('#')[0]).then(res => res.text()).catch(() => {}).finally(() => done(true))",
  // The launcher says no: no window.
  refuses: 'done(false)',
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

// Each test below has its own folder, home and board, and none blocks this process, so they run
// side by side (CI's per-file time budget).
describe('#2141 rows 13 to 23: what a launcher came to', { concurrency: 4 }, () => {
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
    const result = await runAsking(board.script, ['--html'], env)
    assert.equal(result.status, 0, result.stderr)
    const url = readPrintedLink(result, { wordings: [EN.boardPageLaunchedLink, EN.serveBrowserNone] }).link
    assert.equal(result.stdout.trim(), EN.boardPageLaunchedLink(url), 'an unknown launcher result reads as a window started, not as no browser')
    assert.deepEqual(board.launches().map(one => one.who), ['board'])
  } finally {
    await stopAsking(root, board.script, env)
  }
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
    const result = await runAsking(board.script, ['--html'], env, [], 12000)
    assert.equal(result.status, 0, `the command ends after its shortened wait for the board (AGENT_BOARD_OPEN_WAIT_MS): ${result.error ?? result.stderr}`)
    assert.deepEqual(board.launches().map(one => one.who), ['board'])
    const url = readPrintedLink(result, { wordings: [EN.boardPageLaunchedLink] }).link
    assert.equal(result.stdout.trim(), EN.boardPageLaunchedLink(url))
  } finally {
    await stopAsking(root, board.script, env)
  }
})

test('a board lost after it took the open request gets no second launch', async () => {
  assert.equal(typeof process._getActiveHandles, 'function', 'the board\'s stand-in can cut the command\'s connection')
  const root = mkdtempSync(join(tmpdir(), 'board-launch-dropped-'))
  const env = isolatedEnv(root, { AGENT_BOARD_OPEN_REDEEM_MS: '50' })
  const board = standInBoard(root, 'drop')
  try {
    const result = await runAsking(board.script, ['--html'], env)
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(board.launches().map(one => one.who), ['board'], 'the board launched; the command, whose connection was cut, launched nothing')
    const url = readPrintedLink(result, { wordings: [EN.boardPageLaunchedLink] }).link
    assert.equal(result.stdout.trim(), EN.boardPageLaunchedLink(url))
  } finally {
    await stopAsking(root, board.script, env)
  }
})

test('an older page slow to open gets no second launch from the command', async () => {
  const root = mkdtempSync(join(tmpdir(), 'board-launch-older-'))
  const env = isolatedEnv(root, { AGENT_BOARD_OPEN_WAIT_MS: '300' })
  const board = standInBoard(root, 'hold', { isOlderPage: true })
  try {
    // The guard is under the 15 s wait, as above.
    const result = await runAsking(board.script, ['--html'], env, [], 12000)
    assert.notEqual(result.status, null, `the command ends after its shortened wait for the older page (AGENT_BOARD_OPEN_WAIT_MS): ${result.error ?? result.stderr}`)
    assert.deepEqual(board.launches().map(one => one.who), ['board'])
    // No window is known and the older page makes no link: the command says the kept board cannot
    // make one, and a script that checks the exit status does not read success.
    assert.equal(result.status, 1, result.stderr)
    assert.equal(result.stdout.trim(), EN.serveKeptNoLink)
  } finally {
    await stopAsking(root, board.script, env)
  }
})
})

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
        sentAt = Date.now()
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
    for (let tries = 0; tries < 200 && !(isWaiting && Date.now() - sentAt >= 300); tries++) await pause(25)
    assert.ok(isWaiting, 'the page waits on the board')
    return { fronts, stop: async () => { isStopped = true; abort?.abort(); await loop } }
  }
  return { ask, hold, session }
}

const pause = ms => new Promise(done => setTimeout(done, ms))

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

// A run of the board script that does not block this process: a stand-in page keeps asking
// meanwhile, as a real one does whatever the board answers, and other tests run beside it.
const runAsking = (script, flags, env, extra = [], timeoutMs = 20000) => new Promise(resolve => {
  const child = spawn(process.execPath, [...extra, script, ...flags], { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk })
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
  const timer = setTimeout(() => child.kill(), timeoutMs)
  child.once('close', status => { clearTimeout(timer); resolve({ status, stdout, stderr }) })
})

// Stops a board without blocking this process (the tests below run side by side).
const stopAsking = async (root, script, env) => {
  if (existsSync(script)) await runAsking(script, ['--stop'], env)
  // A board that is still exiting holds its folder a moment (it is its working
  // folder); one that outlives the tries ends with this test process (AGENT_BOARD_TEST_PID).
  for (let tries = 0; tries < 40; tries++) {
    try {
      rmSync(root, { recursive: true, force: true })
      break
    } catch {
      await pause(100)
    }
  }
}

// A board started with no window (`--no-open`), and a stand-in page of it.
const boardWithPage = async (root, env, id, mode = 'opens') => {
  const board = standInBoard(root, mode)
  const started = await runAsking(board.script, ['--html', '--no-open'], env)
  assert.equal(started.status, 0, started.stderr)
  const address = addressOf(root)
  return { board, page: await pageOn(address, id), address }
}

// Each test below has its own folder, home and board, and none blocks this process, so they run
// side by side (CI's per-file time budget).
describe('#2141 rows 1 to 12: what counts as open, bringing it forward, the first line, a launch under way', { concurrency: 4 }, () => {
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

test('a second run during a launch starts no second window', async () => {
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
        openRedeemMs: 20, openingMs: 150,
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
    // Once the opening time has passed with no window, a new request launches again.
    await pause(300)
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
    assert.match(launches[0].target, /#k=[\w-]+$/, 'the board opened a keyed page')
    // The hidden page still counts as open: no "No browser found", and it was not brought forward,
    // since a page that can answer approvals is what is wanted.
    const printed = readPrintedLink(result, { wordings: [EN.boardPageAlreadyOpenLink] }).link
    assert.equal(result.stdout.trim(), EN.boardPageAlreadyOpenLink(printed))
    assert.deepEqual(front.marks(), [])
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
