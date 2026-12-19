// What the daily version check's tests share (#1819): a registry on this computer that counts its requests, a home of its
// own, a page server started from source, and the terminal board. Nothing here reaches npm.
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerHooks } from 'node:module'
import { after } from 'node:test'
import assert from 'node:assert/strict'
import { pause } from './wait.mjs'

registerHooks({ resolve(specifier, context, next) {
  try { return next(specifier, context) } catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND' || !specifier.startsWith('.')) throw error
    return next(`${specifier}.ts`, context)
  }
} })
export const { boardVersion, startServer } = await import('../../scripts/board-serve.ts')
const { addressFileName: receiverFileName, addressKey: receiverKey } = await import('../../hooks/receiver.ts')
const { parseProgress } = await import('../../hooks/parse.ts')
const { buildView } = await import('../../hooks/view.ts')
const { readSettings, updateSettings } = await import('../../scripts/settings-file.ts')
const { withBoardSettings } = await import('../../hooks/board-settings.ts')
export const { EN } = await import('../../hooks/strings-en.ts')

// The module under test is loaded inside each test, never at the top of a test file: on a checkout without it the file
// still loads, and each test fails on its own, at that import where the test needs the module (as `startBoard` does).
export const versionCheck = () => import('../../scripts/version-check.ts')

export const COMMAND = 'npx @wenyuchiou/agent-board@latest setup --update'
export const newer = `${Number(boardVersion.split('.')[0]) + 1}.0.0`
export const lower = '0.0.1'
export const DAY_MS = 86_400_000
// What the page sends with each read of the board; the terminal's route refresh sends the token only.
export const PAGE = { 'x-board-page': 'p-synthetic' }

const roots = []
const boards = []
const registries = []
const savedRegistry = process.env.npm_config_registry
// A board that setup installed, with its own data folder: the page and the terminal board name the update from it. The
// plugin-written board has no such folder (#1819).
export const dataDir = mkdtempSync(join(tmpdir(), 'version-check-data-'))
roots.push(dataDir)
writeFileSync(join(dataDir, 'install-codex.json'), '{}\n')
globalThis.AGENT_BOARD = { codexRoot: dataDir }
after(async () => {
  if (savedRegistry === undefined) delete process.env.npm_config_registry
  else process.env.npm_config_registry = savedRegistry
  for (const board of boards) await board.close()
  for (const registry of registries) await registry.close()
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

// `mode`: 'ok' answers `version`; 'fail' answers 500; 'junk' answers text that is not a version; 'hang' never answers;
// 'hold' answers once `release()` is called; 'redirect' answers 302 to `second`, a stub of its own that counts what reaches it.
export const registry = async (mode, version = newer) => {
  const stub = { hits: 0, urls: [], mode, version, held: [], closed: 0, second: null }
  const server = createServer((req, res) => {
    stub.hits += 1
    stub.urls.push(req.url)
    req.socket.on('close', () => { stub.closed += 1 })
    if (stub.mode === 'hang') return
    const answer = () => {
      if (stub.mode === 'fail') { res.writeHead(500, { 'content-type': 'application/json' }); res.write('{"error":'); return }
      if (stub.mode === 'redirect') { res.writeHead(302, { location: `${stub.second.url}${req.url}` }); res.end(); return }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(stub.mode === 'junk' ? '{"version":"latest-ish"}' : JSON.stringify({ name: '@wenyuchiou/agent-board', version: stub.version }))
    }
    if (stub.mode === 'hold') stub.held.push(answer)
    else answer()
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  stub.url = `http://127.0.0.1:${server.address().port}`
  stub.release = () => { for (const answer of stub.held.splice(0)) answer() }
  stub.close = () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve) })
  registries.push(stub)
  process.env.npm_config_registry = stub.url
  return stub
}

// A home of its own with a progress file, the address file the board keeps its records beside, and the settings file.
export const homeFor = () => {
  const root = mkdtempSync(join(tmpdir(), 'version-check-'))
  roots.push(root)
  const home = join(root, 'home')
  const progress = join(home, '.claude', 'progress.md')
  mkdirSync(join(home, '.claude'), { recursive: true })
  writeFileSync(progress, '# Progress\n')
  const folder = join(home, '.cache', 'agent-board')
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  const file = join(folder, receiverFileName(receiverKey(progress)))
  const at = suffix => file.replace(/\.json$/, suffix)
  return { root, home, progress, folder, file, record: at('-version-check.json'), settings: join(home, '.claude', 'progress-settings.json'), at }
}
export const claimsOf = place => readdirSync(place.folder).filter(name => /-version-check\.\d+\.claim$/.test(name))
export const writeOff = place => writeFileSync(place.settings, '{"versionCheck":false}\n')

// Starts the page server the way the board script does, with the settings file as the gate and the switch's store.
// `page: false` leaves out the first board read a page makes; `ms` is the hourly timer's wait.
export const startBoard = async (place = homeFor(), { check = true, page = true, ms, now } = {}) => {
  const gate = (await versionCheck()).versionCheckOffAt
  const messages = join(place.root, `messages-${Math.random().toString(16).slice(2)}`)
  mkdirSync(messages)
  let stopped
  const isStopped = new Promise(done => { stopped = done })
  const opened = []
  const address = await new Promise((resolve, reject) => {
    startServer({
      port: 0, messagesDirectory: messages, routes: [], s: EN, ping: {}, addressFile: place.file, ...(check ? { versionCheck: true } : {}),
      ...(gate === undefined ? {} : { isVersionCheckOff: () => gate(place.settings) }),
      setVersionCheck: isOn => updateSettings(place.settings, text => withBoardSettings(text, { versionCheck: isOn }, true)),
      ...(ms === undefined ? {} : { versionCheckMs: ms }), ...(now === undefined ? {} : { now }),
      view: () => buildView(parseProgress(readFileSync(place.progress, 'utf8')), [], null, Date.now(), 0, {}, EN),
      pending: () => [], act: () => '', tidy: () => '', clean: () => '', sweep: () => {}, sweepMs: 60_000,
      paste: () => ({ isAdded: false, note: '' }), failure: () => null, idleMs: 0,
      open: async url => { opened.push(url); return true },
      onReady: url => { resolve(url); return true },
      onListenError: reject,
      onStop: () => { stopped(); reject(new Error('stopped before ready')) },
    })
  })
  const url = new URL(address)
  const token = url.searchParams.get('t')
  const origin = `http://127.0.0.1:${url.port}`
  const call = async (path, body, headers = {}) => {
    const response = await fetch(new URL(path, origin), { method: body === undefined ? 'GET' : 'POST', headers: { 'x-board-token': token, ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) })
    const text = await response.text()
    return { status: response.status, body: text === '' ? {} : JSON.parse(text) }
  }
  const board = { ...place, origin, token, opened, call, model: async () => (await call('/api/board')).body, close: async () => { await call('/api/close', {}).catch(() => undefined); await isStopped } }
  boards.push(board)
  // A page's first read of the board, which names the page, is what starts the check.
  if (check && page) await call('/api/board', undefined, PAGE)
  return board
}

// The page the board opened: it trades the key for its secret, as a page does.
export const openPage = async board => {
  assert.equal((await board.call('/api/open', { asApp: true })).status, 200)
  const key = /[#&]k=([\w-]+)$/.exec(board.opened.at(-1) ?? '')?.[1]
  assert.ok(key, 'the board opened its page with a one-time key')
  const paired = await board.call('/api/approvals/pair', { key }, { origin: board.origin, 'x-board-page': 'p-synthetic' })
  assert.equal(paired.status, 200)
  return { origin: board.origin, 'x-board-page': 'p-synthetic', 'x-board-visible': '1', 'x-board-approve': paired.body.secret }
}

export const waitFor = async (what, isDone, ms = 4_000) => {
  const until = Date.now() + ms
  while (Date.now() < until) { if (isDone()) return; await pause(25) }
  assert.fail(`timed out waiting for ${what}`)
}
// A second home with the switch on: when it asks and writes, the checking works here, so a home that sent nothing was held back
// by what the test set up and not by a check that never runs.
export const control = async () => {
  const place = homeFor()
  await startBoard(place)
  // The day is written before the request goes out and the claim is given back when it ends: both say the request is over.
  await waitFor('the control home to ask', () => existsSync(place.record) && claimsOf(place).length === 0)
}
export const recordOf = place => JSON.parse(readFileSync(place.record, 'utf8'))
export const writeRecord = (place, checkedAt, latest) => writeFileSync(place.record, `${JSON.stringify({ checkedAt: new Date(checkedAt).toISOString(), ...(latest === undefined ? {} : { latest }) })}\n`)

// Makes one file unreadable for this account while its folder stays writable, and returns what undoes it; null when this
// account cannot (a test then skips).
export const makeUnreadable = file => {
  const user = process.env.USERNAME ?? ''
  const isWin = process.platform === 'win32'
  if (isWin) spawnSync('icacls', [file, '/deny', `${user}:(RD)`], { windowsHide: true })
  else { if (process.getuid?.() === 0) return null; spawnSync('chmod', ['000', file]) }
  const undo = () => { if (isWin) spawnSync('icacls', [file, '/remove:d', user], { windowsHide: true }); else spawnSync('chmod', ['600', file]) }
  try { readFileSync(file); undo(); return null } catch { return undo }
}

// The terminal board from source, with a made-up home and the stub registry: it reads the record and never asks.
let terminals = 0
const terminalSetup = (place, extra, isPlugin, dataRoot) => {
  const root = new URL('../../', import.meta.url).href
  const source = `import { registerHooks, stripTypeScriptTypes } from 'node:module'
import { readFileSync } from 'node:fs'
registerHooks({ resolve(specifier, context, nextResolve) {
  if (context.parentURL?.startsWith(${JSON.stringify(root)}) && /^\\.\\.?\\//.test(specifier) && !/\\.[a-z]+$/i.test(specifier)) return nextResolve(specifier + '.ts', context)
  return nextResolve(specifier, context)
}, load(url, context, nextLoad) {
  if (url.startsWith(${JSON.stringify(root)}) && url.endsWith('.ts')) return { format: 'module', source: stripTypeScriptTypes(readFileSync(new URL(url), 'utf8'), { mode: 'transform' }), shortCircuit: true }
  return nextLoad(url, context)
} })
globalThis.AGENT_BOARD = { path: ${JSON.stringify(place.progress)}, lang: 'en'${isPlugin ? '' : `, codexRoot: ${JSON.stringify(dataRoot)}`} }
await import(${JSON.stringify(new URL('../../scripts/board-cli.ts', import.meta.url).href)})
`
  terminals += 1
  const script = join(place.root, `terminal-${terminals}.mjs`)
  writeFileSync(script, source)
  const env = { ...process.env, NO_COLOR: '1', HOME: place.home, USERPROFILE: place.home, XDG_RUNTIME_DIR: '', CLAUDE_PROGRESS_FILE: '', AGENT_BOARD_PACKAGE_VERSION: '', ...extra }
  return { script, env }
}
export const terminalBoard = (place, extra = {}, isPlugin = false, dataRoot = dataDir) => {
  const { script, env } = terminalSetup(place, extra, isPlugin, dataRoot)
  const result = spawnSync(process.execPath, [script, '--print'], { env, encoding: 'utf8', timeout: 60_000 })
  assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`)
  return result.stdout
}
// The same, without blocking this process: the stand-in registry lives here and must keep answering.
export const terminalBoardAsync = (place, extra = {}, isPlugin = false, dataRoot = dataDir) => new Promise((resolve, reject) => {
  const { script, env } = terminalSetup(place, extra, isPlugin, dataRoot)
  const child = spawn(process.execPath, [script, '--print'], { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  let out = '', err = ''
  // A board that never ends is stopped after a minute, as terminalBoard's limit does; 'close' waits for it to exit.
  const timer = setTimeout(() => child.kill(), 60_000)
  child.stdout.on('data', chunk => { out += chunk })
  child.stderr.on('data', chunk => { err += chunk })
  child.on('error', error => { clearTimeout(timer); reject(error) })
  child.on('close', status => { clearTimeout(timer); status === 0 ? resolve(out) : reject(new Error(`terminal board exited ${status}\n${err}\n${out}`)) })
})

// Without AGENT_BOARD_TEST_PID the child has no check of its own on the test's process (#959), so a watcher of the kit's
// stops it once `parent` (this test process) is gone, a killed run included, and goes when the child does.
const WATCH = `const [parent, child] = process.argv.slice(1).map(Number)
const alive = pid => { try { process.kill(pid, 0); return true } catch (error) { return error.code !== 'ESRCH' } }
setInterval(() => {
  if (!alive(child)) process.exit(0)
  if (!alive(parent)) { try { process.kill(child) } catch {} process.exit(0) }
}, 500)`

// The page server as a child (`--serve-child`), the way setup starts it but without AGENT_BOARD_TEST_PID; `flags` go after
// `--serve-child`. `read` is a page's read of the board; the child is ended after the test, and the kit waits for it to exit.
export const pageChild = async (place, flags = [], parent = process.pid) => {
  const { script, env } = terminalSetup(place, {}, false, dataDir)
  delete env.AGENT_BOARD_TEST_PID
  const run = join(place.root, 'run')
  mkdirSync(run, { recursive: true, mode: 0o700 })
  const child = spawn(process.execPath, [script, '--serve-child', ...flags], { cwd: place.home, env: { ...env, XDG_RUNTIME_DIR: run, TEMP: place.home, TMP: place.home, APPDATA: place.home, LOCALAPPDATA: place.home }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  let err = ''
  child.stderr.on('data', chunk => { err += chunk })
  spawn(process.execPath, ['-e', WATCH, String(parent), String(child.pid)], { stdio: 'ignore', windowsHide: true })
  // Settles when the child exits; a failed spawn settles it too, so cleanup never waits on a child that never ran.
  const exited = once(child, 'exit').catch(() => {})
  boards.push({ close: async () => { child.kill(); await exited } })
  const url = await new Promise((done, fail) => {
    let out = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', chunk => { out += chunk; if (out.includes('\n')) done(new URL(out.split('\n')[0].trim())) })
    child.once('exit', code => fail(new Error(`the page server child exited ${code}: ${err}`)))
  })
  return { pid: child.pid, exited, read: () => fetch(new URL('/api/board', url.origin), { headers: { 'x-board-token': url.searchParams.get('t'), ...PAGE } }) }
}
