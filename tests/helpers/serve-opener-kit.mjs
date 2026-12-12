// Helpers that tests/serve-opener.test.mjs and tests/serve-opener-front.test.mjs share (#2141): runs that do not block the
// test process, an environment of the test's own, and the board script with its browser launches replaced by a stand-in.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
// A namespace import: a launch seam #2141 adds is missing on main, and only its own tests fail.
import * as dock from '../../hooks/board-dock.ts'
import { BOARD_SCRIPT } from '../../hooks/board-script.ts'
import { withoutSsh } from './printed-link.mjs'
import { BROWSER_LOAD } from './open-code.mjs'
// Missing on main: only the launch tests fail then.
const watchers = await import('../../scripts/launch-watch.ts').catch(() => ({}))

// A run of the board script that does not block this process: a stand-in page keeps asking
// meanwhile, as a real one does whatever the board answers, and other tests run beside it.
export const runAsking = (script, flags, env, extra = [], timeoutMs = 20000) => new Promise(resolve => {
  const child = spawn(process.execPath, [...extra, script, ...flags], { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk })
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
  const timer = setTimeout(() => child.kill(), timeoutMs)
  child.once('close', status => { clearTimeout(timer); resolve({ status, stdout, stderr }) })
})

export const pause = ms => new Promise(done => setTimeout(done, ms))


export const needs = name => {
  const found = dock[name] ?? watchers[name]
  assert.equal(typeof found, 'function', `${name} is exported by the launch modules (#2141 launch seam)`)
  return found
}

// An environment of its own: a home in the test's folder, no SSH, no agent or Codex home, and a test
// process id, so the board ends with the test and reads no Codex home.
export const isolatedEnv = (root, extra = {}) => {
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
export const STAND_IN_BOARD = {
  // The launcher was killed at its limit after it had the browser's arguments.
  unknown: "done('unknown')",
  // The launcher is still running: the board's /api/open never answers.
  hold: '',
  // The board took the request; the command's connection is then cut, and the board answers anyway.
  drop: "for (const one of process._getActiveHandles()) if (one && typeof one.destroy === 'function' && typeof one.remotePort === 'number') one.destroy(); done(true)",
  // The window opens and loads its link, as a real one does.
  opens: `${BROWSER_LOAD}.then(res => res.text()).catch(() => {}).finally(() => done(true))`,
  // The launcher says no: no window.
  refuses: 'done(false)',
}
export const standInBoard = (root, board, { isOlderPage = false, isBefore2141 = false } = {}) => {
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
  if (isBefore2141) {
    // A board from after one-use links but before #2141: its ping has no pageHeardAgo (only pageAgo, a page in sight
    // within 10 s), and it has no /api/front route.
    const heard = 'pageHeardAgo: pageHeardAgo(Date.now()), '
    assert.equal(text.split(heard).length - 1, 1, 'locates pageHeardAgo in the ping answer')
    text = text.replace(heard, () => '')
    const front = 'url.pathname === "/api/front"'
    assert.equal(text.split(front).length - 1, 1, 'locates the /api/front route')
    text = text.replace(front, () => 'url.pathname === "/api/front-not-in-this-release"')
  }
  assert.ok(text.includes('var isNoWindowHere = () => false;') && !text.includes('openInBrowser = (target, done, asApp = false)'), 'the stand-ins replaced the real launchers')
  writeFileSync(script, `globalThis.AGENT_BOARD = ${JSON.stringify({ path: progress, lang: 'en' })}\n${text}`)
  const launches = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [])
  return { script, launches }
}

// Stops a board without blocking this process (the tests below run side by side).
export const stopAsking = async (root, script, env) => {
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

// Runs a launch script in Windows PowerShell under watchStartLaunch with real timers. Its limit is
// the test's guard against a hung PowerShell, not a wait the test depends on.
export const runWatched = (script, watchStartLaunch) => new Promise(resolve => {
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
